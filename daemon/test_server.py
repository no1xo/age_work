import json
import socket
import stat
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

from llama_client import ProposalCard
from server import (BoundedThreadingHTTPServer, RequestError, SessionHub, make_handler,
                    validate_observation, validate_feedback, configured_llm_url)
from orchestrator import SlotOrchestrator
from slot_registry import SlotRegistry


def envelope(sequence=1, session="a" * 32, origin="https://example.test", reason="output_change"):
    return {
        "origin": origin,
        "session_id": session,
        "sequence": sequence,
        "reason": reason,
        "goal": "Sonucu doğrula",
        "slots": [{"id": "slot-1", "kind": "output", "role": "output", "label": "Results", "text": "Three results"}],
    }


class FakeOrchestrator:
    def __init__(self, goal, started=None, release=None):
        self.goal = goal
        self.cancel = threading.Event()
        self.started, self.release = started, release
        self.latest = None
        self.calls = 0
        self.last_error = None
        self.observations = 0
        self.second_observed = threading.Event()
        self.feedbacks = []
        self.authorized_actions = []
        self.delivered = None
        self.registry = None
        self.force_refreshes = []

    def record_action_authorized(self, action_type, risk, high_risk_confirmed):
        self.authorized_actions.append((action_type, risk, high_risk_confirmed))

    def record_feedback(self, rating, advice_id, sequence, metadata):
        self.feedbacks.append((rating, advice_id, sequence, metadata))

    def observe(self, origin, slots, force_refresh=False):
        self.force_refreshes.append(force_refresh)
        self.latest = (origin, slots)
        self.observations += 1
        if self.observations >= 2:
            self.second_observed.set()

    def advise(self):
        self.calls += 1
        if self.calls == 1 and self.started:
            self.started.set()
            self.release.wait(2)
        return ProposalCard("intent", None, "low", 0.75, f"snapshot-{self.latest[1][0]['value']}", None)

    def decide(self, decision):
        if decision == "abort":
            self.cancel.set()


class LlmConfigurationTests(unittest.TestCase):
    def test_llm_base_url_uses_environment_override(self):
        with patch.dict("os.environ", {"LLAMA_BASE_URL": "http://127.0.0.1:8081"}):
            self.assertEqual(configured_llm_url(), "http://127.0.0.1:8081")

    def test_llm_base_url_default_remains_localhost(self):
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(configured_llm_url(), "http://127.0.0.1:8080")


class SessionHubTests(unittest.TestCase):
    def test_validates_origin_session_sequence_and_bounded_slots(self):
        self.assertEqual(validate_observation(envelope())[2], 1)
        for payload in (
            envelope(origin="https://example.test/path"),
            envelope(origin="https://example.test:bad"),
            {**envelope(), "untrusted": True},
            envelope(session="not-a-session"),
            envelope(sequence=True),
            envelope(reason="execute"),
            {**envelope(), "slots": []},
        ):
            with self.assertRaises(RequestError):
                validate_observation(payload)

    def test_bounded_chat_context_and_sensitive_goal_validation(self):
        payload = envelope()
        payload["goal"] = "Kullanıcı: " + ("context " * 850)
        self.assertEqual(validate_observation(payload)[4], payload["goal"].strip())
        with self.assertRaisesRegex(RequestError, "invalid_goal"):
            validate_observation({**envelope(), "goal": "x" * 8001})
        for goal in (
            "Contact person@example.test",
            "My password is hunter2",
            "API key: local-secret-value",
            "OTP=123456",
        ):
            with self.subTest(goal=goal), self.assertRaisesRegex(RequestError, "sensitive_goal"):
                validate_observation({**envelope(), "goal": goal})

    def test_llm_failure_is_reported_instead_of_remaining_pending_forever(self):
        fake = FakeOrchestrator("goal")
        fake.last_error = "llm_http_401"
        fake.advise = lambda: None
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)

        status, result = hub.observe(envelope())

        self.assertEqual(status, 502)
        self.assertEqual(result, {
            "error": "llm_inference_failed",
            "detail": "llm_http_401",
            "sequence": 1,
        })

    def test_manual_refresh_is_forwarded_to_orchestrator(self):
        fake = FakeOrchestrator("goal")
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        self.assertEqual(hub.observe(envelope())[0], 200)
        self.assertEqual(hub.observe(envelope(sequence=2, reason="manual_refresh"))[0], 200)
        self.assertEqual(fake.force_refreshes, [False, True])

    def test_rejects_stale_sequence_and_session_origin_change(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        status, result = hub.observe(envelope())
        self.assertEqual(status, 200)
        self.assertIn("data", result)
        with self.assertRaisesRegex(RequestError, "stale_observation"):
            hub.observe(envelope())
        with self.assertRaisesRegex(RequestError, "session_origin_mismatch"):
            hub.observe(envelope(sequence=2, origin="https://other.test"))

    def test_action_authorization_is_bound_to_current_advice_and_single_use(self):
        from types import SimpleNamespace

        fake = FakeOrchestrator("goal")
        target = SimpleNamespace(slot_id="internal-action", ax_ref="slot-2", kind="action",
                                 role="button", label="Search", masked=False, missing_since=None)
        fake.registry = SimpleNamespace(
            slots={"internal-action": target},
            is_current=lambda _delta, _now: True,
        )
        fake.delivered = SimpleNamespace(fingerprint={"internal-action": "version"})
        def action_advice():
            return ProposalCard("intent", None, "low", 0.75, "Tıkla", None,
                                "click", "internal-action", None)
        fake.advise = action_advice
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        status, result = hub.observe(envelope())
        self.assertEqual(status, 200)
        advice = result["data"]
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["sequence"], "advice_id": advice["advice_id"],
            "action_type": "click", "target_slot_id": "slot-2",
            "confirmed": False, "high_risk_confirmed": False,
        }
        self.assertEqual(hub.authorize_action(payload), (200, {"data": {"authorized": True}}))
        self.assertEqual(fake.authorized_actions, [("click", "low", False)])
        with self.assertRaisesRegex(RequestError, "action_already_authorized"):
            hub.authorize_action(payload)

    def test_action_authorization_rejects_stale_wrong_target_and_unconfirmed_high_risk(self):
        from types import SimpleNamespace

        fake = FakeOrchestrator("goal")
        target = SimpleNamespace(slot_id="internal-action", ax_ref="slot-2", kind="action",
                                 role="submit", label="Submit", masked=False, missing_since=None)
        fake.registry = SimpleNamespace(
            slots={"internal-action": target},
            is_current=lambda _delta, _now: True,
        )
        fake.delivered = SimpleNamespace(fingerprint={"internal-action": "version"})
        fake.advise = lambda: ProposalCard("intent", None, "high", 0.75, "Gönder", None,
                                           "submit", "internal-action", None)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, advice = hub.observe(envelope())
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
            "action_type": "submit", "target_slot_id": "slot-2",
            "confirmed": False, "high_risk_confirmed": False,
        }
        with self.assertRaisesRegex(RequestError, "high_risk_confirmation_required"):
            hub.authorize_action(payload)
        with self.assertRaisesRegex(RequestError, "stale_action_target"):
            hub.authorize_action({**payload, "target_slot_id": "slot-999"})
        self.assertEqual(hub.authorize_action({**payload, "confirmed": True, "high_risk_confirmed": True})[0], 200)

    def test_action_authorization_ignores_unrelated_expired_lost_slots(self):
        from types import SimpleNamespace

        current_view = {
            "slot_id": "internal-action", "kind": "action", "role": "button",
            "label": "Open", "text": "Open",
        }
        target = SimpleNamespace(
            slot_id="internal-action", ax_ref="slot-2", kind="action", role="button",
            label="Open", masked=False, missing_since=None, view=lambda: dict(current_view),
        )
        fake = FakeOrchestrator("goal")
        fake.registry = SimpleNamespace(
            slots={"internal-action": target},
            is_current=lambda _delta, _now: False,
            is_fingerprint_current=lambda _delta: True,
        )
        fake.delivered = SimpleNamespace(
            fingerprint={}, inputs=[],
            changed=[{**current_view, "streaming": True}],
            lost=["old-unrelated-slot"],
        )
        fake.advise = lambda: ProposalCard("intent", None, "low", 0.75, "Aç", None,
                                           "click", "internal-action", None)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, advice = hub.observe(envelope())
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
            "action_type": "click", "target_slot_id": "slot-2",
            "confirmed": True, "high_risk_confirmed": False,
        }
        self.assertEqual(hub.authorize_action(payload)[0], 200)

    def test_streaming_action_target_must_match_exact_delivered_slot(self):
        from types import SimpleNamespace

        now = time.monotonic()
        current_view = {
            "slot_id": "internal-action", "kind": "action", "role": "button",
            "label": "Open", "text": "Open",
        }
        target = SimpleNamespace(
            slot_id="internal-action", ax_ref="slot-2", kind="action", role="button",
            label="Open", masked=False, missing_since=None, view=lambda: dict(current_view),
        )
        fake = FakeOrchestrator("goal")
        fake.registry = SimpleNamespace(
            slots={"internal-action": target},
            is_current=lambda _delta, _now: True,
        )
        fake.delivered = SimpleNamespace(
            fingerprint={},
            inputs=[],
            changed=[{**current_view, "streaming": True}],
        )
        fake.advise = lambda: ProposalCard("intent", None, "low", 0.75, "Aç", None,
                                           "click", "internal-action", None)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, advice = hub.observe(envelope())
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
            "action_type": "click", "target_slot_id": "slot-2",
            "confirmed": True, "high_risk_confirmed": False,
        }
        self.assertEqual(hub.authorize_action(payload)[0], 200)
        self.assertEqual(fake.authorized_actions[-1], ("click", "low", False))

        fake2 = FakeOrchestrator("goal")
        changed_view = {**current_view, "text": "Different"}
        target2 = SimpleNamespace(
            slot_id="internal-action", ax_ref="slot-2", kind="action", role="button",
            label="Open", masked=False, missing_since=None, view=lambda: dict(changed_view),
        )
        fake2.registry = SimpleNamespace(
            slots={"internal-action": target2},
            is_current=lambda _delta, _now: True,
        )
        fake2.delivered = SimpleNamespace(
            fingerprint={}, inputs=[], changed=[{**current_view, "streaming": True}],
        )
        fake2.advise = lambda: ProposalCard("intent", None, "low", 0.75, "Aç", None,
                                            "click", "internal-action", None)
        hub2 = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake2)
        _, advice2 = hub2.observe(envelope())
        payload2 = {**payload, "sequence": advice2["data"]["sequence"],
                    "advice_id": advice2["data"]["advice_id"]}
        with self.assertRaisesRegex(RequestError, "stale_action_target"):
            hub2.authorize_action(payload2)

    def test_high_impact_action_labels_require_server_second_confirmation(self):
        from types import SimpleNamespace

        for label in ("Delete account", "Share account", "Grant access",
                      "Enable public access", "Approve request", "Upload file",
                      "Paylaş", "İzin ver", "Etkinleştir", "Dışarı aktar"):
            with self.subTest(label=label):
                fake = FakeOrchestrator("goal")
                target = SimpleNamespace(slot_id="internal-action", ax_ref="slot-2", kind="action",
                                         role="button", label=label, masked=False, missing_since=None)
                fake.registry = SimpleNamespace(
                    slots={"internal-action": target},
                    is_current=lambda _delta, _now: True,
                )
                fake.delivered = SimpleNamespace(fingerprint={"internal-action": "version"})
                fake.advise = lambda: ProposalCard("intent", None, "low", 0.75, "Devam et", None,
                                                   "click", "internal-action", None)
                hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
                _, advice = hub.observe(envelope())
                payload = {
                    "origin": "https://example.test", "session_id": "a" * 32,
                    "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
                    "action_type": "click", "target_slot_id": "slot-2",
                    "confirmed": False, "high_risk_confirmed": False,
                }
                with self.assertRaisesRegex(RequestError, "high_risk_confirmation_required"):
                    hub.authorize_action(payload)
                self.assertEqual(hub.authorize_action({**payload, "confirmed": True, "high_risk_confirmed": True})[0], 200)
                self.assertEqual(fake.authorized_actions[-1], ("click", "high", True))

    def test_sensitive_page_context_requires_second_confirmation(self):
        from types import SimpleNamespace

        fake = FakeOrchestrator("goal")
        target = SimpleNamespace(slot_id="internal-action", ax_ref="slot-2", kind="action",
                                 role="button", label="Search", masked=False, missing_since=None)
        fake.registry = SimpleNamespace(
            slots={"internal-action": target},
            is_current=lambda _delta, _now: True,
        )
        fake.delivered = SimpleNamespace(
            fingerprint={"internal-action": "version"},
            inputs=[{"slot_id": "sensitive-input", "masked": True, "text": "[REDACTED]"}],
            changed=[],
        )
        fake.advise = lambda: ProposalCard("intent", None, "low", 0.75, "Ara", None,
                                           "click", "internal-action", None)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, advice = hub.observe(envelope())
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
            "action_type": "click", "target_slot_id": "slot-2",
            "confirmed": True, "high_risk_confirmed": False,
        }
        with self.assertRaisesRegex(RequestError, "high_risk_confirmation_required"):
            hub.authorize_action(payload)
        self.assertEqual(hub.authorize_action({**payload, "confirmed": True, "high_risk_confirmed": True})[0], 200)
        self.assertEqual(fake.authorized_actions[-1], ("click", "high", True))

    def test_navigation_action_is_written_to_durable_audit(self):
        with tempfile.TemporaryDirectory() as directory:
            audit_path = Path(directory) / "audit.jsonl"
            orchestrator = SlotOrchestrator("goal", object(), audit_path)
            orchestrator.record_action_authorized("navigate", "high", True)
            event = json.loads(audit_path.read_text(encoding="utf-8").strip())
            self.assertEqual(event["event"], "ACTION_AUTHORIZED")
            self.assertEqual(event["action_type"], "navigate")
            self.assertEqual(event["risk"], "high")
            self.assertTrue(event["high_risk_confirmation"])

    def test_navigation_authorization_requires_observed_link_and_second_confirmation(self):
        from types import SimpleNamespace

        fake = FakeOrchestrator("goal")
        target = SimpleNamespace(slot_id="internal-link", ax_ref="slot-3", kind="action",
                                 role="link", label="Open result", masked=False, missing_since=None)
        fake.registry = SimpleNamespace(
            slots={"internal-link": target},
            is_current=lambda _delta, _now: True,
        )
        fake.delivered = SimpleNamespace(fingerprint={"internal-link": "version"})
        fake.advise = lambda: ProposalCard("intent", None, "high", 0.75, "Bağlantıyı aç", None,
                                           "navigate", "internal-link", None)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, advice = hub.observe(envelope())
        payload = {
            "origin": "https://example.test", "session_id": "a" * 32,
            "sequence": advice["data"]["sequence"], "advice_id": advice["data"]["advice_id"],
            "action_type": "navigate", "target_slot_id": "slot-3",
            "confirmed": True, "high_risk_confirmed": False,
        }
        with self.assertRaisesRegex(RequestError, "high_risk_confirmation_required"):
            hub.authorize_action(payload)
        self.assertEqual(hub.authorize_action({**payload, "confirmed": True, "high_risk_confirmed": True})[0], 200)
        self.assertEqual(fake.authorized_actions[-1], ("navigate", "high", True))

    def test_feedback_is_bound_to_current_advice_and_single_use(self):
        fake = FakeOrchestrator("goal")
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        status, result = hub.observe(envelope())
        self.assertEqual(status, 200)
        advice_id = result["data"]["advice_id"]
        sequence = result["data"]["sequence"]
        payload = {
            "origin": "https://example.test",
            "session_id": "a" * 32,
            "sequence": sequence,
            "advice_id": advice_id,
            "rating": "helpful",
        }
        self.assertEqual(hub.feedback(payload), (200, {"data": {"recorded": True}}))
        self.assertEqual(fake.feedbacks, [(
            "helpful", advice_id, sequence, {
                "risk": "low", "confidence": 0.75,
                "target_present": False, "expected_output_present": False,
            }
        )])
        with self.assertRaisesRegex(RequestError, "feedback_already_recorded"):
            hub.feedback(payload)
        with self.assertRaisesRegex(RequestError, "invalid_feedback_rating"):
            validate_feedback({**payload, "rating": "execute"})

    def test_feedback_audit_links_rating_to_non_content_advice_metadata(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            audit_path = Path(temp_dir) / "audit.jsonl"
            orchestrator = SlotOrchestrator("goal", object(), audit_path=audit_path)
            orchestrator.record_feedback(
                "helpful", "d" * 32, 9, {
                    "risk": "high", "confidence": 0.75,
                    "target_present": True, "expected_output_present": False,
                }
            )
            event = json.loads(audit_path.read_text(encoding="utf-8"))
            self.assertEqual(event["event"], "USER_FEEDBACK")
            self.assertEqual(event["risk"], "high")
            self.assertEqual(event["confidence"], 0.75)
            self.assertTrue(event["target_present"])
            self.assertFalse(event["expected_output_present"])
            self.assertNotIn("advice", event)
            self.assertNotIn("page", event)

    def test_feedback_rejects_unvalidated_advice_metadata(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            orchestrator = SlotOrchestrator(
                "goal", object(), audit_path=Path(temp_dir) / "audit.jsonl"
            )
            with self.assertRaisesRegex(ValueError, "invalid_feedback_metadata"):
                orchestrator.record_feedback(
                    "helpful", "e" * 32, 1, {
                        "risk": "low", "confidence": True,
                        "target_present": False, "expected_output_present": False,
                    }
                )

    def test_feedback_audit_is_durable_minimal_and_private(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            audit_path = Path(temp_dir) / "nested" / "audit.jsonl"
            orchestrator = SlotOrchestrator("goal", object(), audit_path=audit_path)
            metadata = {
                "risk": "medium", "confidence": 0.75,
                "target_present": False, "expected_output_present": False,
            }
            orchestrator.record_feedback("not_helpful", "b" * 32, 7, metadata)

            event = json.loads(audit_path.read_text(encoding="utf-8"))
            self.assertEqual(event["event"], "USER_FEEDBACK")
            self.assertEqual(event["rating"], "not_helpful")
            self.assertEqual(event["advice_id"], "b" * 32)
            self.assertEqual(event["sequence"], 7)
            self.assertEqual(event["risk"], "medium")
            self.assertEqual(event["confidence"], 0.75)
            self.assertEqual(set(event), {
                "ts", "event", "rating", "advice_id", "sequence",
                "risk", "confidence", "target_present", "expected_output_present",
            })
            self.assertEqual(stat.S_IMODE(audit_path.stat().st_mode), 0o600)

            unavailable = SlotOrchestrator("goal", object(), audit_path=Path(temp_dir))
            with self.assertRaises(OSError):
                unavailable.record_feedback("helpful", "c" * 32, 8, metadata)

    def test_feedback_rejects_wrong_origin_and_stale_advice(self):
        fake = FakeOrchestrator("goal")
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        _, result = hub.observe(envelope())
        payload = {
            "origin": "https://other.test",
            "session_id": "a" * 32,
            "sequence": result["data"]["sequence"],
            "advice_id": result["data"]["advice_id"],
            "rating": "not_helpful",
        }
        with self.assertRaisesRegex(RequestError, "session_origin_mismatch"):
            hub.feedback(payload)
        self.assertEqual(hub.observe(envelope(sequence=2))[0], 200)
        payload["origin"] = "https://example.test"
        with self.assertRaisesRegex(RequestError, "stale_feedback"):
            hub.feedback(payload)

    def test_newer_snapshot_supersedes_inflight_and_gets_latest_result(self):
        started, release = threading.Event(), threading.Event()
        fake = FakeOrchestrator("goal", started, release)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        results = {}
        first = threading.Thread(target=lambda: results.setdefault("first", hub.observe(envelope(1))))
        first.start()
        self.assertTrue(started.wait(1))
        latest = envelope(2)
        latest["slots"][0]["text"] = "Latest results"
        second = threading.Thread(target=lambda: results.setdefault("second", hub.observe(latest)))
        second.start()
        self.assertTrue(fake.second_observed.wait(1))
        release.set()
        first.join(2)
        second.join(2)
        self.assertEqual(results["first"], (409, {"error": "superseded_observation"}))
        self.assertEqual(results["second"][0], 200)
        self.assertIn("snapshot-Latest results", results["second"][1]["data"]["advice"])

    def test_stop_supersedes_inflight_observation_and_rejects_replay(self):
        started, release = threading.Event(), threading.Event()
        fake = FakeOrchestrator("goal", started, release)
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        results = {}
        first = threading.Thread(target=lambda: results.setdefault("first", hub.observe(envelope(1))))
        first.start()
        self.assertTrue(started.wait(1))

        self.assertTrue(hub.stop("a" * 32, 1))
        self.assertTrue(fake.cancel.is_set())
        release.set()
        first.join(2)

        self.assertFalse(first.is_alive())
        self.assertEqual(results["first"], (409, {"error": "superseded_observation"}))
        with self.assertRaisesRegex(RequestError, "session_stopped"):
            hub.observe(envelope(1))

    def test_real_slot_registry_and_orchestrator_return_browser_slot_identity(self):
        class FakeLLM:
            def propose(self, goal, delta, cancel):
                target = delta.changed[0]["slot_id"]
                return ProposalCard("intent", target, "low", 0.95, "Sonucu doğrula", None)

        llm = FakeLLM()
        def factory(goal):
            class SettledOrchestrator(SlotOrchestrator):
                def observe(self, origin, slots):
                    super().observe(origin, slots)
                    time.sleep(0.02)
            return SettledOrchestrator(goal, llm, registry=SlotRegistry(settle_s=0.01, max_wait_s=0.02))

        hub = SessionHub(llm, "goal", orchestrator_factory=factory)
        status, result = hub.observe(envelope())
        self.assertEqual(status, 200)
        self.assertEqual(result["data"]["target_slot_id"], "slot-1")
        self.assertEqual(result["data"]["advice"], "Sonucu doğrula")
    def test_stop_cancels_and_removes_session(self):
        fake = FakeOrchestrator("goal")
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: fake)
        hub.observe(envelope())
        self.assertTrue(hub.stop("a" * 32, 1))
        self.assertTrue(fake.cancel.is_set())
        self.assertEqual(hub.session_count, 0)
        self.assertFalse(hub.stop("a" * 32, 1))

    def test_stop_tombstone_rejects_late_old_request_but_allows_newer_sequence(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        self.assertFalse(hub.stop("a" * 32, 1))
        with self.assertRaisesRegex(RequestError, "session_stopped"):
            hub.observe(envelope(1))
        status, result = hub.observe(envelope(2))
        self.assertEqual(status, 200)
        self.assertIn("data", result)

    def test_http_body_read_times_out_and_releases_worker(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        server = BoundedThreadingHTTPServer(
            ("127.0.0.1", 0), make_handler(hub), max_workers=1, request_timeout_s=0.1
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        client = socket.create_connection(server.server_address, timeout=2)
        try:
            client.sendall(
                f"POST /v1/observe HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{server.server_port}\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 100\r\n"
                "Connection: close\r\n\r\n"
                "{"
                .encode()
            )
            response = client.recv(4096)
            self.assertIn(b"408 Request Timeout", response)
            # The timed-out connection must release its bounded worker slot.
            with urlopen(f"http://127.0.0.1:{server.server_port}/health", timeout=2) as health:
                self.assertEqual(json.loads(health.read())["status"], "ok")
        finally:
            client.close()
            server.shutdown()
            server.server_close()
            thread.join(1)

    def test_http_rejects_ambiguous_host_and_body_framing(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        server = BoundedThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def raw_request(request):
            with socket.create_connection(server.server_address, timeout=2) as client:
                client.sendall(request.encode("ascii"))
                response = b""
                while True:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response += chunk
                return response

        host = f"127.0.0.1:{server.server_port}"
        try:
            duplicate_host = raw_request(
                f"GET /health HTTP/1.1\r\nHost: {host}\r\n"
                f"Host: {host}\r\nConnection: close\r\n\r\n"
            )
            self.assertIn(b"403 Forbidden", duplicate_host)

            duplicate_length = raw_request(
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 0\r\nContent-Length: 1\r\n"
                "Connection: close\r\n\r\n"
            )
            self.assertIn(b"400 Bad Request", duplicate_length)

            transfer_encoding = raw_request(
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 0\r\nTransfer-Encoding: chunked\r\n"
                "Connection: close\r\n\r\n"
            )
            self.assertIn(b"400 Bad Request", transfer_encoding)

            for malformed_length in ("+0", "-0", "0_0"):
                malformed = raw_request(
                    f"POST /v1/observe HTTP/1.1\r\nHost: {host}\r\n"
                    "Content-Type: application/json\r\n"
                    f"Content-Length: {malformed_length}\r\n"
                    "Connection: close\r\n\r\n"
                )
                self.assertIn(b"400 Bad Request", malformed)
                self.assertIn(b"invalid_content_length", malformed)
                self.assertEqual(hub.session_count, 0)

            expect_continue = raw_request(
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 0\r\nExpect: 100-continue\r\n"
                "Connection: close\r\n\r\n"
            )
            self.assertIn(b"417 Expectation Failed", expect_continue)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(1)

    def test_http_rejects_non_utf8_json_body_without_creating_session(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        server = BoundedThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        host, port = server.server_address
        try:
            body = json.dumps(envelope()).encode("utf-16")
            request = (
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}:{port}\r\n"
                "Content-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii") + body
            with socket.create_connection((host, port), timeout=2) as client:
                client.sendall(request)
                response = b""
                while True:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response += chunk
            self.assertIn(b"400 Bad Request", response)
            self.assertIn(b"invalid_json", response)
            self.assertEqual(hub.session_count, 0)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(1)

    def test_http_rejects_duplicate_json_keys_at_every_depth(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        server = BoundedThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        host, port = server.server_address
        try:
            payload = json.dumps(envelope()).replace(
                '"sequence": 1', '"sequence": 1, "sequence": 2', 1
            )
            request = (
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}:{port}\r\n"
                "Content-Type: application/json\r\n"
                f"Content-Length: {len(payload.encode('utf-8'))}\r\n"
                "Connection: close\r\n\r\n" + payload
            )
            with socket.create_connection((host, port), timeout=2) as client:
                client.sendall(request.encode("utf-8"))
                response = b""
                while True:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response += chunk
            self.assertIn(b"400 Bad Request", response)
            self.assertIn(b"duplicate_json_key", response)
            self.assertEqual(hub.session_count, 0)

            payload = json.dumps(envelope()).replace(
                '"text": "Three results"', '"text": "safe", "text": "override"', 1
            )
            request = (
                f"POST /v1/observe HTTP/1.1\r\nHost: {host}:{port}\r\n"
                "Content-Type: application/json\r\n"
                f"Content-Length: {len(payload.encode('utf-8'))}\r\n"
                "Connection: close\r\n\r\n" + payload
            )
            with socket.create_connection((host, port), timeout=2) as client:
                client.sendall(request.encode("utf-8"))
                response = b""
                while True:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response += chunk
            self.assertIn(b"400 Bad Request", response)
            self.assertIn(b"duplicate_json_key", response)
            self.assertEqual(hub.session_count, 0)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(1)

    def test_http_health_and_observation_endpoints(self):
        hub = SessionHub(object(), "goal", orchestrator_factory=lambda goal: FakeOrchestrator(goal))
        server = BoundedThreadingHTTPServer(("127.0.0.1", 0), make_handler(hub))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            with urlopen(base + "/health", timeout=2) as response:
                self.assertEqual(json.loads(response.read())["status"], "ok")
            with urlopen(Request(base + "/health", headers={"Origin": "chrome-extension://" + "a" * 32}), timeout=2) as response:
                self.assertEqual(response.status, 200)
            for headers in (
                {"Host": f"attacker.test:{server.server_port}"},
                {"Origin": "https://attacker.test"},
            ):
                with self.assertRaises(HTTPError) as rejected:
                    urlopen(Request(base + "/health", headers=headers), timeout=2)
                self.assertEqual(rejected.exception.code, 403)
            incompatible_charset = Request(
                base + "/v1/observe", data=json.dumps(envelope()).encode(),
                headers={"Content-Type": "application/json; charset=utf-16"},
            )
            with self.assertRaises(HTTPError) as rejected_charset:
                urlopen(incompatible_charset, timeout=2)
            self.assertEqual(rejected_charset.exception.code, 415)
            self.assertEqual(hub.session_count, 0)

            ambiguous_charset = Request(
                base + "/v1/observe", data=json.dumps(envelope()).encode(),
                headers={"Content-Type": "application/json; charset=utf-8; charset=utf-16"},
            )
            with self.assertRaises(HTTPError) as rejected_ambiguous_charset:
                urlopen(ambiguous_charset, timeout=2)
            self.assertEqual(rejected_ambiguous_charset.exception.code, 415)
            self.assertEqual(hub.session_count, 0)

            utf8_charset = Request(
                base + "/v1/observe", data=json.dumps(envelope()).encode(),
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
            with urlopen(utf8_charset, timeout=2) as response:
                observed = json.loads(response.read())
                self.assertIn("data", observed)
            feedback = Request(base + "/v1/feedback",
                               data=json.dumps({
                                   "origin": "https://example.test",
                                   "session_id": "a" * 32,
                                   "sequence": observed["data"]["sequence"],
                                   "advice_id": observed["data"]["advice_id"],
                                   "rating": "helpful",
                               }).encode(),
                               headers={"Content-Type": "application/json"})
            with urlopen(feedback, timeout=2) as response:
                self.assertTrue(json.loads(response.read())["data"]["recorded"])
            stop = Request(base + "/v1/stop",
                           data=json.dumps({"session_id": "a" * 32, "sequence": 1}).encode(),
                           headers={"Content-Type": "application/json"})
            with urlopen(stop, timeout=2) as response:
                self.assertTrue(json.loads(response.read())["data"]["stopped"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(1)


if __name__ == "__main__":
    unittest.main()
