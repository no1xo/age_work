import json
import tempfile
import unittest
from pathlib import Path

from llama_client import ProposalCard, parse_card
from models import high_risk_action_label, sensitive_label, sensitive_value
from orchestrator import SlotOrchestrator

O = "https://a.test"


def inp(v="", **k):
    return {"kind": "input", "name": "Search", "ax_ref": "a1", "value": v, **k}


def out(v, **k):
    return {"kind": "output", "name": "Results", "ax_ref": "a2", "value": v, **k}


class LLM:
    calls, fail, during = 0, False, None

    def propose(self, goal, delta, cancel):
        self.calls += 1
        self.delta = delta
        if self.during:
            self.during()
        if self.fail:
            raise TimeoutError
        return ProposalCard("x", None, "low", 1.0, "y", None)


class T(unittest.TestCase):
    def test_high_impact_action_labels_require_second_confirmation(self):
        for label in ("Share account", "Grant access", "Enable public access",
                      "Approve request", "Download archive", "Upload file",
                      "Transfer funds", "Pay invoice", "Delete account",
                      "Paylaş", "İzin ver", "Etkinleştir", "Kabul et",
                      "Dışarı aktar", "Geri yükle", "Abone ol", "İmzala"):
            with self.subTest(label=label):
                self.assertTrue(high_risk_action_label(label), label)

        for label in ("Open results", "Search", "View details", "Next page"):
            with self.subTest(label=label):
                self.assertFalse(high_risk_action_label(label), label)

    def setUp(self):
        self.t, self.llm = 0.0, LLM()
        self.dir = tempfile.TemporaryDirectory()
        self.o = SlotOrchestrator("g", self.llm, Path(self.dir.name) / "a.jsonl", clock=lambda: self.t)

    def tearDown(self):
        self.dir.cleanup()

    def step(self, *slots, dt=5.0, origin=O):
        self.o.observe(origin, list(slots))
        self.t += dt
        self.o.observe(origin, list(slots))
        return self.o.advise()

    def test_draft_and_scroll_skip_llm(self):
        self.step(inp(), out("0"))
        self.assertIsNone(self.step(inp("abc", bbox=[0, 900, 1, 901]), out("0")))
        self.assertEqual(self.llm.calls, 1)

    def test_manual_refresh_replays_unchanged_observation(self):
        self.step(out("stable"))
        self.o.observe(O, [out("stable")], force_refresh=True)
        self.t += 5
        self.assertIsNotNone(self.o.advise())
        self.assertEqual(self.llm.calls, 2)
        self.assertIn("MANUAL_REFRESH", self.llm.delta.reasons)
        self.assertEqual(self.llm.delta.changed[0]["text"], "stable")

    def test_manual_refresh_invalidates_inflight_inference(self):
        self.step(out("stable"))
        self.llm.during = lambda: self.o.observe(O, [out("changed")], force_refresh=True)
        self.assertIsNone(self.step(out("changed")))
        self.llm.during = None
        self.assertIsNotNone(self.step(out("changed")))
        self.assertIn("MANUAL_REFRESH", self.llm.delta.reasons)

    def test_failure_does_not_lose_change(self):
        self.llm.fail = True
        self.assertIsNone(self.step(out("18")))
        self.llm.fail = False
        self.assertIsNotNone(self.step(out("18")))

    def test_stale_is_discarded(self):
        self.llm.during = lambda: self.o.observe(O, [out("new")])
        self.assertIsNone(self.step(out("old")))
        self.llm.during = None
        self.assertIsNotNone(self.step(out("new")))

    def test_stream_tail_is_not_lost(self):
        self.o.observe(O, [out("a")])
        self.t = 9
        self.o.observe(O, [out("ab")])
        self.llm.during = lambda: self.o.observe(O, [out("abc")])
        self.assertIsNotNone(self.o.advise())
        self.llm.during = None
        self.assertIsNotNone(self.step(out("abc")))
        self.assertEqual(self.llm.delta.changed[0]["text"], "abc")

    def test_change_beyond_excerpt_is_seen(self):
        self.step(out("a" * 500))
        self.assertIsNotNone(self.step(out("a" * 200 + "b" + "a" * 299)))

    def test_secrets_never_reach_llm_or_log(self):
        self.step(inp("hunter2", name="Şifre"),
                  inp("opaque-session-value", name="Session ID", ax_ref="a3"),
                  inp("opaque-cookie-value", name="Cookie", ax_ref="a4"),
                  inp("opaque-csrf-value", name="CSRF token", ax_ref="a5"),
                  out("kart 4111 1111 1111 1111"))
        sent = json.dumps([self.llm.delta.inputs, self.llm.delta.changed])
        log = self.o.audit_path.read_text()
        for secret in ("hunter2", "4111", "opaque-session-value",
                       "opaque-cookie-value", "opaque-csrf-value"):
            self.assertNotIn(secret, sent + log)

    def test_origin_switch_clears_memory(self):
        self.step(out("1"))
        self.step(out("2", name="Other"), origin="https://b.test")
        self.assertEqual(len(self.o.registry.slots), 1)

    def test_breaker_opens_then_recovers(self):
        self.llm.fail = True
        for _ in range(5):
            self.step(out("1"))
        self.assertEqual(self.llm.calls, 3)
        self.llm.fail = False
        self.assertIsNotNone(self.step(out("1"), dt=40))

    def test_submit_without_outcome(self):
        self.step(inp("q"))
        self.step(inp("q", submitted=True), dt=1)
        self.assertIsNotNone(self.step(inp("q"), dt=15))
        self.assertIn("NO_OUTCOME", self.llm.delta.reasons)

    def test_bad_model_output_rejected(self):
        self.step(out("1"))
        with self.assertRaises(ValueError):
            parse_card('{"intent":"a","instruction_for_user":"b","confidence":true,"risk":"low"}', self.llm.delta)

    def test_slot_registry_rejects_non_origin_and_bad_time(self):
        with self.assertRaises(ValueError):
            self.o.registry.observe("https://example.test/path", [out("x")], 1.0)
        with self.assertRaises(ValueError):
            self.o.registry.observe(O, [out("x")], float("nan"))

    def test_slot_registry_ignores_malformed_slots(self):
        malformed = [
            None,
            {"kind": "input", "name": "x", "value": "x", "bbox": [0, 1]},
            {"kind": "output", "name": "x", "value": "x", "bbox": [0, 1, float("inf"), 3]},
            {"kind": "input", "name": [], "value": "x"},
            out("x"),
        ]
        self.o.registry.observe(O, malformed, 1.0)
        self.assertEqual(len(self.o.registry.slots), 1)

    def test_personal_data_is_classified_before_model_egress(self):
        for label in ("Email address", "phoneNumber", "TCKN", "Doğum tarihi", "Full name"):
            self.assertTrue(sensitive_label(label), label)
        for label in ("Search", "Results", "Open settings", "Next page"):
            self.assertFalse(sensitive_label(label), label)
        for label in ("Passport number", "Postal code", "SSN", "Tax ID", "Account number",
                      "Bank account", "Routing number", "Sort code", "Recovery code",
                      "Backup code", "Security answer", "Security question", "Authorization",
                      "Cookie", "Session ID", "CSRF token", "XSRF token", "Bearer token",
                      "Database URL", "Connection string", "Webhook secret"):
            self.assertTrue(sensitive_label(label), label)
        for value in ("AKIA1234567890ABCDEF", "ghp_" + "a" * 36,
                      "github_pat_" + "b" * 30,
                      "npm_" + "n" * 36, "glpat-" + "g" * 24,
                      "AIza" + "A" * 35, "sk_" + "live_" + "s" * 24,
                      "xoxb-" + "x" * 10,
                      "-----BEGIN PRIVATE KEY-----"):
            self.assertTrue(sensitive_value(value), value)
        for value in ("person@example.test", "+90 532 123 45 67", "12345678901", "123-45-6789",
                      "api_key=custom-local-secret", "access_token: opaque-value",
                      "private_key is material", "one_time_code=123456",
                      '"client_secret": "opaque-secret-value"',
                      "refresh_token=opaque-refresh-value",
                      "Authorization: Bearer opaque-bearer-value",
                      "connection_string = postgres://user:pass@host/db",
                      "clientSecret=opaque-camel-secret",
                      "accessToken: opaque-camel-token",
                      "apiKey=opaque-api-key",
                      "session_id=opaque-session", "csrf_token=opaque-csrf",
                      "cookie: opaque-cookie", "bearer=opaque-bearer"):
            self.assertTrue(sensitive_value(value), value)

    def test_slot_registry_bounds_configuration(self):
        from slot_registry import SlotRegistry
        with self.assertRaises(ValueError):
            SlotRegistry(max_slots=0)
        with self.assertRaises(ValueError):
            SlotRegistry(settle_s=10, max_wait_s=2)

    def test_slot_delta_compression(self):
        # Verify unchanged slots are omitted from changed delta
        self.step(out("initial"), out("stable", ax_ref="a2"))
        # Second step with same slots (no change) should not trigger LLM advice or should have empty changed if forced
        card = self.step(out("initial"), out("stable", ax_ref="a2"))
        self.assertIsNone(card)


if __name__ == "__main__":
    unittest.main()
