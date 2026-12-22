import json
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from llama_client import Cancelled, LlamaSlotClient, SYSTEM

from llama_client import build_schema, parse_card
from models import Delta


class LlamaClientValidationTests(unittest.TestCase):
    def setUp(self):
        self.delta = Delta(
            origin="https://example.test",
            reasons=["OUTCOME_OBSERVED"],
            changed=[{"slot_id": "s1", "kind": "output", "label": "Results", "text": "Found 3 items"}],
            inputs=[],
            lost=[],
        )

    def card(self, **overrides):
        value = {
            "intent": "Sonuçları kontrol et",
            "target_slot_id": "s1",
            "risk": "low",
            "confidence": 0.75,
            "instruction_for_user": "İlk sonucu doğrula",
            "expected_output_slot": None,
            "action": {"type": "none", "input_target_slot_id": None,
                       "action_target_slot_id": None, "value": None},
        }
        value.update(overrides)
        return json.dumps(value)

    def test_schema_limits_slot_references(self):
        schema = build_schema(["s1"])
        self.assertEqual(schema["properties"]["target_slot_id"]["enum"], ["s1", None])
        restricted = build_schema(["s1", "i1"], ["s1"])
        self.assertEqual(restricted["properties"]["expected_output_slot"]["enum"], ["s1", None])
        self.assertEqual(schema["properties"]["confidence"]["enum"], [0, 0.25, 0.5, 0.75, 1])
        self.assertFalse(schema["additionalProperties"])
        self.assertEqual(schema["properties"]["action"]["properties"]["type"]["enum"], ["none"])
        with_inputs = build_schema(["s1", "i1"], ["s1"], ["i1"], {})
        self.assertEqual(with_inputs["properties"]["action"]["properties"]["type"]["enum"],
                         ["none", "fill"])
        with_actions = build_schema(["s1", "b1", "s2"], ["s1"], [],
                                    {"b1": "button", "s2": "submit"})
        self.assertEqual(with_actions["properties"]["action"]["properties"]["type"]["enum"],
                         ["none", "click", "submit"])
        self.assertIn("yalnızca JSON", SYSTEM)
        self.assertIn("target_slot_id", SYSTEM)
        self.assertIn("tipli bir sözleşme", SYSTEM)
        links = build_schema(["link1"], [], [], {"link1": "link"})
        self.assertIn("navigate", links["properties"]["action"]["properties"]["type"]["enum"])
        self.assertNotIn("navigate", with_actions["properties"]["action"]["properties"]["type"]["enum"])
        self.assertNotIn("Klavye ve fare yalnızca kullanıcıdadır", SYSTEM)

    def test_planner_schema_forbids_every_browser_action(self):
        schema = build_schema(
            ["input-1", "button-1", "submit-1", "link-1"],
            ["output-1"],
            ["input-1"],
            {"button-1": "button", "submit-1": "submit", "link-1": "link"},
            allow_actions=False,
        )
        action = schema["properties"]["action"]
        self.assertEqual(action["properties"]["type"]["enum"], ["none"])
        self.assertEqual(action["properties"]["input_target_slot_id"]["enum"], [None])
        self.assertEqual(action["properties"]["action_target_slot_id"]["enum"], [None])
        self.assertEqual(action["properties"]["value"]["enum"], [""])

    def test_validates_typed_fill_click_and_submit_proposals(self):
        input_delta = Delta(self.delta.origin, self.delta.reasons, self.delta.changed,
                            [{"slot_id": "i1", "kind": "input", "role": "input",
                              "label": "Search", "text": ""}], self.delta.lost)
        fill = parse_card(self.card(action={"type": "fill", "input_target_slot_id": "i1", "action_target_slot_id": None, "value": "query"}), input_delta)
        self.assertEqual((fill.action_type, fill.action_target_slot_id, fill.action_value),
                         ("fill", "i1", "query"))
        action_delta = Delta(self.delta.origin, self.delta.reasons,
                             self.delta.changed + [
                                 {"slot_id": "b1", "kind": "action", "role": "button", "label": "Search", "text": "Search"},
                                 {"slot_id": "sub1", "kind": "action", "role": "submit", "label": "Submit", "text": "Submit"},
                                 {"slot_id": "link1", "kind": "action", "role": "link", "label": "Open result", "text": "Open result"}],
                             self.delta.inputs, self.delta.lost)
        click = parse_card(self.card(action={"type": "click", "input_target_slot_id": None, "action_target_slot_id": "b1", "value": None}), action_delta)
        submit = parse_card(self.card(action={"type": "submit", "input_target_slot_id": None, "action_target_slot_id": "sub1", "value": None}), action_delta)
        navigate = parse_card(self.card(action={"type": "navigate", "input_target_slot_id": None, "action_target_slot_id": "link1", "value": None}), action_delta)
        self.assertEqual(click.action_type, "click")
        self.assertEqual(submit.risk, "high")
        self.assertEqual((navigate.action_type, navigate.risk), ("navigate", "high"))

    def test_none_action_discards_model_filled_target_and_value_fields(self):
        card = parse_card(self.card(action={
            "type": "none", "input_target_slot_id": "s1",
            "action_target_slot_id": "s1", "value": "ignored",
        }), self.delta)
        self.assertEqual(card.action_type, "none")
        self.assertIsNone(card.action_target_slot_id)
        self.assertIsNone(card.action_value)

    def test_rejects_invalid_or_sensitive_action_targets_and_values(self):
        with self.assertRaisesRegex(ValueError, "fill_target_must_be_input"):
            parse_card(self.card(action={"type": "fill", "input_target_slot_id": "s1", "action_target_slot_id": None, "value": "query"}), self.delta)
        input_delta = Delta(self.delta.origin, self.delta.reasons, self.delta.changed,
                            [{"slot_id": "i1", "kind": "input", "role": "input", "label": "Search", "text": ""}],
                            self.delta.lost)
        with self.assertRaisesRegex(ValueError, "invalid_fill_value"):
            parse_card(self.card(action={"type": "fill", "input_target_slot_id": "i1", "action_target_slot_id": None, "value": "person@example.test"}), input_delta)
        button_delta = Delta(self.delta.origin, self.delta.reasons,
                             self.delta.changed + [{"slot_id": "b1", "kind": "action", "role": "button", "label": "Button", "text": "Go"}],
                             self.delta.inputs, self.delta.lost)
        with self.assertRaisesRegex(ValueError, "submit_target_must_be_submit_control"):
            parse_card(self.card(action={"type": "submit", "input_target_slot_id": None, "action_target_slot_id": "b1", "value": None}), button_delta)
        with self.assertRaisesRegex(ValueError, "navigate_target_must_be_link"):
            parse_card(self.card(action={"type": "navigate", "input_target_slot_id": None, "action_target_slot_id": "b1", "value": None}), button_delta)

    def test_rejects_duplicate_json_keys_at_every_depth(self):
        duplicate_root = self.card().replace('"risk": "low"', '"risk": "low", "risk": "high"', 1)
        duplicate_action = self.card().replace('"type": "none"', '"type": "none", "type": "click"', 1)
        for payload in (duplicate_root, duplicate_action):
            with self.subTest(payload=payload), self.assertRaisesRegex(ValueError, "duplicate_json_key"):
                parse_card(payload, self.delta)

    def test_rejects_extra_and_missing_fields(self):
        with self.assertRaises(ValueError):
            parse_card(self.card(extra="unexpected"), self.delta)
        with self.assertRaises(ValueError):
            parse_card(json.dumps({"intent": "only"}), self.delta)

    def test_rejects_unbounded_text_and_invalid_slot_type(self):
        with self.assertRaises(ValueError):
            parse_card(self.card(instruction_for_user="x" * 301), self.delta)
        with self.assertRaises(ValueError):
            parse_card(self.card(target_slot_id=["s1"]), self.delta)

    def test_rejects_personal_values_echoed_in_model_output(self):
        with self.assertRaisesRegex(ValueError, "sensitive_model_output"):
            parse_card(self.card(instruction_for_user="Contact person@example.test now"), self.delta)

    def test_expected_output_must_reference_an_output_slot(self):
        delta = Delta(
            origin=self.delta.origin,
            reasons=self.delta.reasons,
            changed=self.delta.changed,
            inputs=[{"slot_id": "i1", "kind": "input", "label": "Search", "text": "query"}],
            lost=[],
        )
        with self.assertRaisesRegex(ValueError, "expected_output_slot_must_be_output"):
            parse_card(self.card(expected_output_slot="i1"), delta)

    def test_sensitive_expected_output_forces_high_risk(self):
        delta = Delta(
            origin=self.delta.origin,
            reasons=self.delta.reasons,
            changed=[
                {"slot_id": "s1", "kind": "output", "label": "Results", "text": "Found 3 items"},
                {"slot_id": "s2", "kind": "output", "label": "Password", "text": "[REDACTED]"},
            ],
            inputs=[],
            lost=[],
        )
        card = parse_card(self.card(expected_output_slot="s2", risk="low"), delta)
        self.assertEqual(card.risk, "high")

    def test_sensitive_target_forces_high_risk(self):
        delta = Delta(
            origin=self.delta.origin, reasons=self.delta.reasons,
            changed=[{"slot_id": "s1", "kind": "output", "label": "Password", "text": "[REDACTED]"}],
            inputs=[], lost=[]
        )
        card = parse_card(self.card(risk="low"), delta)
        self.assertEqual(card.risk, "high")

    def test_llm_endpoint_must_be_loopback_http_without_url_components(self):
        invalid_urls = (
            "https://127.0.0.1:8080",
            "http://example.com:8080",
            "http://127.0.0.1:8080/proxy",
            "http://user:pass@127.0.0.1:8080",
            "http://127.0.0.1:8080/?token=secret",
            "http://127.0.0.1:8080/#fragment",
            "http://127.0.0.1:not-a-port",
            "http://127.0.0.1:99999",
            "http://[::1",
        )
        for url in invalid_urls:
            with self.subTest(url=url), self.assertRaises(ValueError):
                LlamaSlotClient(base_url=url)
        self.assertEqual(LlamaSlotClient(base_url="http://[::1]:8080").url,
                         "http://[::1]:8080/v1/chat/completions")
        local_client = LlamaSlotClient()
        proxy_handlers = [
            handler for handler in local_client.opener.handlers
            if isinstance(handler, urllib.request.ProxyHandler)
        ]
        self.assertEqual(proxy_handlers, [],
                         "local model opener must not consult environment proxy settings")

    def test_llm_timeout_must_be_finite_and_bounded(self):
        for timeout in (0, -1, float("inf"), float("nan"), True, 601):
            with self.subTest(timeout=timeout), self.assertRaises(ValueError):
                LlamaSlotClient(timeout_s=timeout)

    def test_agent_deadline_clamps_provider_request_timeout(self):
        captured = {}

        class Deadline:
            def is_set(self):
                return False
            def remaining(self):
                return 0.05

        class CapturingOpener:
            def open(self, _request, timeout):
                captured["timeout"] = timeout
                raise TimeoutError("mock_deadline")

        client = LlamaSlotClient(timeout_s=30)
        client.opener = CapturingOpener()
        with self.assertRaisesRegex(TimeoutError, "mock_deadline"):
            client.propose("test goal", self.delta, Deadline())
        self.assertGreater(captured["timeout"], 0)
        self.assertLessEqual(captured["timeout"], 0.05)

    def test_llm_client_does_not_follow_redirects(self):
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(307)
                self.send_header("Location", "http://127.0.0.1:9/collect")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = LlamaSlotClient(f"http://127.0.0.1:{server.server_port}", timeout_s=3)
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                client.propose("test goal", self.delta, threading.Event())
            self.assertEqual(rejected.exception.code, 307)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=1)

    def test_local_server_stream_contract_uses_response_format(self):
        payload = self.card()
        captured = {}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                captured["request"] = json.loads(self.rfile.read(length))
                captured["authorization"] = self.headers.get("Authorization")
                body = (
                    "data: " + json.dumps({"choices": [{"delta": {"content": payload},
                    "finish_reason": None}]}) + "\n\n"
                    "data: [DONE]\n\n"
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = LlamaSlotClient(f"http://127.0.0.1:{server.server_port}", timeout_s=3,
                                     api_key="test-secret")
            card = client.propose("test goal", self.delta, threading.Event())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=1)

        request = captured["request"]
        self.assertIn("response_format", request)
        self.assertEqual(request["response_format"]["type"], "json_schema")
        self.assertEqual(request["response_format"]["json_schema"]["name"], "slot_advice")
        self.assertTrue(request["response_format"]["json_schema"]["strict"])
        self.assertEqual(request["response_format"]["json_schema"]["schema"], build_schema(["s1"]))
        self.assertEqual(card.target_slot_id, "s1")
        self.assertEqual(captured["authorization"], "Bearer test-secret")

    def test_cancellation_interrupts_idle_sse_read(self):
        started = threading.Event()
        cancel = threading.Event()
        errors = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b"data: ")
                self.wfile.flush()
                started.set()
                time.sleep(1.5)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        client = LlamaSlotClient(f"http://127.0.0.1:{server.server_port}", timeout_s=5)
        worker = threading.Thread(target=lambda: self._capture_error(
            lambda: client.propose("test goal", self.delta, cancel), errors), daemon=True)
        worker.start()
        try:
            self.assertTrue(started.wait(1))
            cancel.set()
            worker.join(1)
            self.assertFalse(worker.is_alive(), "cancel did not interrupt the SSE read")
            self.assertIsInstance(errors[0], Cancelled)
        finally:
            server.shutdown()
            server.server_close()
            server_thread.join(1)

    @staticmethod
    def _capture_error(call, errors):
        try:
            call()
        except Exception as exc:
            errors.append(exc)
    def test_rejects_oversized_sse_line(self):
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                body = b"data: " + (b"x" * 17_000) + b"\\n"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = LlamaSlotClient(f"http://127.0.0.1:{server.server_port}", timeout_s=3)
            with self.assertRaisesRegex(ValueError, "sse_line_too_large"):
                client.propose("test goal", self.delta, threading.Event())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=1)


if __name__ == "__main__":
    unittest.main()
