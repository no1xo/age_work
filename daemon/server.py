from __future__ import annotations

import argparse
import ipaddress
import logging
import os
import json
import re
import secrets
import socket
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from llama_client import LlamaSlotClient
from models import high_risk_action_label, sensitive_value
from orchestrator import SlotOrchestrator


SESSION_ID = re.compile(r"^[a-f0-9]{32}$")
MAX_BODY_BYTES = 131_072
MAX_GOAL_CHARS = 8_000
REQUEST_TIMEOUT_SECONDS = 10.0


def configured_llm_url() -> str:
    return os.environ.get("LLAMA_BASE_URL", "http://127.0.0.1:8080")


def _reject_duplicate_json_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise RequestError("duplicate_json_key")
        result[key] = value
    return result


class RequestError(ValueError):
    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.code, self.status = code, status


def validate_observation(payload: object) -> tuple[str, str, int, str, str, list[dict]]:
    required = {"origin", "session_id", "sequence", "reason", "goal", "slots"}
    if not isinstance(payload, dict) or set(payload) != required:
        raise RequestError("invalid_payload")
    origin = payload["origin"]
    if not isinstance(origin, str) or len(origin) > 2048:
        raise RequestError("invalid_origin")
    try:
        parsed = urlsplit(origin)
        port = parsed.port
        valid_origin = (parsed.scheme in ("http", "https") and bool(parsed.hostname)
                        and (port is None or 1 <= port <= 65535)
                        and parsed.username is None and parsed.password is None
                        and parsed.path == "" and not parsed.query and not parsed.fragment
                        and origin == f"{parsed.scheme}://{parsed.netloc}".lower())
    except ValueError:
        valid_origin = False
    if not valid_origin:
        raise RequestError("invalid_origin")
    session_id = payload["session_id"]
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        raise RequestError("invalid_session")
    sequence = payload["sequence"]
    if type(sequence) is not int or not 1 <= sequence <= 2**53 - 1:
        raise RequestError("invalid_sequence")
    reason = payload["reason"]
    if reason not in ("output_change", "form_submit", "manual_refresh"):
        raise RequestError("invalid_reason")
    goal = payload["goal"]
    if not isinstance(goal, str) or not goal.strip() or len(goal) > MAX_GOAL_CHARS:
        raise RequestError("invalid_goal")
    if sensitive_value(goal):
        raise RequestError("sensitive_goal")
    slots = payload["slots"]
    if not isinstance(slots, list) or not 1 <= len(slots) <= 40:
        raise RequestError("invalid_slots")

    seen, total, normalized = set(), 0, []
    for slot in slots:
        if not isinstance(slot, dict) or set(slot) != {"id", "kind", "role", "label", "text"}:
            raise RequestError("invalid_slot")
        slot_id, kind, role = slot["id"], slot["kind"], slot["role"]
        label, text = slot["label"], slot["text"]
        if (not isinstance(slot_id, str) or not re.fullmatch(r"slot-[1-9][0-9]{0,5}", slot_id)
                or slot_id in seen or kind not in ("input", "output", "action")
                or (kind in ("input", "output") and role != kind)
                or (kind == "action" and role not in ("button", "submit", "link"))
                or not isinstance(label, str) or len(label) > 100
                or not isinstance(text, str) or len(text) > 1000):
            raise RequestError("invalid_slot")
        seen.add(slot_id)
        total += len(label) + len(text)
        normalized.append({
            "kind": kind,
            "role_hint": role,
            "name": label,
            "ax_ref": slot_id,
            "value": text,
            "submitted": reason == "form_submit" and kind == "input",
            "sensitive": text == "[REDACTED]",
        })
    if total > 20_000:
        raise RequestError("payload_too_large")
    return origin, session_id, sequence, reason, goal.strip(), normalized


def validate_feedback(payload: object) -> tuple[str, str, int, str, str]:
    required = {"origin", "session_id", "sequence", "advice_id", "rating"}
    if not isinstance(payload, dict) or set(payload) != required:
        raise RequestError("invalid_feedback_payload")
    origin = payload["origin"]
    if not isinstance(origin, str) or len(origin) > 2048:
        raise RequestError("invalid_origin")
    try:
        parsed = urlsplit(origin)
        port = parsed.port
        valid_origin = (parsed.scheme in ("http", "https") and bool(parsed.hostname)
                        and (port is None or 1 <= port <= 65535)
                        and parsed.username is None and parsed.password is None
                        and parsed.path == "" and not parsed.query and not parsed.fragment
                        and origin == f"{parsed.scheme}://{parsed.netloc}".lower())
    except ValueError:
        valid_origin = False
    if not valid_origin:
        raise RequestError("invalid_origin")
    session_id = payload["session_id"]
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        raise RequestError("invalid_session")
    sequence = payload["sequence"]
    if type(sequence) is not int or not 1 <= sequence <= 2**53 - 1:
        raise RequestError("invalid_sequence")
    advice_id = payload["advice_id"]
    if not isinstance(advice_id, str) or not re.fullmatch(r"[a-f0-9]{32}", advice_id):
        raise RequestError("invalid_advice_id")
    rating = payload["rating"]
    if rating not in ("helpful", "not_helpful"):
        raise RequestError("invalid_feedback_rating")
    return origin, session_id, sequence, advice_id, rating


def validate_action(payload: object) -> tuple[str, str, int, str, str, str, bool, bool]:
    required = {"origin", "session_id", "sequence", "advice_id", "action_type",
                "target_slot_id", "confirmed", "high_risk_confirmed"}
    if not isinstance(payload, dict) or set(payload) != required:
        raise RequestError("invalid_action_payload")
    origin = payload["origin"]
    if not isinstance(origin, str) or len(origin) > 2048:
        raise RequestError("invalid_origin")
    try:
        parsed = urlsplit(origin)
        port = parsed.port
        valid_origin = (parsed.scheme in ("http", "https") and bool(parsed.hostname)
                        and (port is None or 1 <= port <= 65535)
                        and parsed.username is None and parsed.password is None
                        and parsed.path == "" and not parsed.query and not parsed.fragment
                        and origin == f"{parsed.scheme}://{parsed.netloc}".lower())
    except ValueError:
        valid_origin = False
    if not valid_origin:
        raise RequestError("invalid_origin")
    session_id = payload["session_id"]
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        raise RequestError("invalid_session")
    sequence = payload["sequence"]
    if type(sequence) is not int or not 1 <= sequence <= 2**53 - 1:
        raise RequestError("invalid_sequence")
    advice_id = payload["advice_id"]
    if not isinstance(advice_id, str) or not re.fullmatch(r"[a-f0-9]{32}", advice_id):
        raise RequestError("invalid_advice_id")
    action_type = payload["action_type"]
    if action_type not in ("click", "fill", "submit", "navigate"):
        raise RequestError("invalid_action_type")
    target_ref = payload["target_slot_id"]
    if not isinstance(target_ref, str) or not re.fullmatch(r"slot-[1-9][0-9]{0,5}", target_ref):
        raise RequestError("invalid_action_target")
    confirmed, high_risk_confirmed = payload["confirmed"], payload["high_risk_confirmed"]
    if type(confirmed) is not bool or type(high_risk_confirmed) is not bool:
        raise RequestError("invalid_confirmation")
    return (origin, session_id, sequence, advice_id, action_type, target_ref,
            confirmed, high_risk_confirmed)


@dataclass
class _Session:
    session_id: str
    origin: str
    goal: str
    orchestrator: SlotOrchestrator
    latest_sequence: int = 0
    last_seen: float = field(default_factory=time.monotonic)
    observation_lock: threading.Lock = field(default_factory=threading.Lock)
    advice_lock: threading.Lock = field(default_factory=threading.Lock)
    last_advice_id: str | None = None
    last_advice_sequence: int = 0
    feedback_recorded: bool = False
    last_advice_metadata: dict = field(default_factory=dict)
    last_action_type: str | None = None
    last_action_target_slot_id: str | None = None
    last_action_risk: str | None = None
    action_consumed: bool = False


class SessionHub:
    """Single policy and inference authority for all browser-extension sessions."""

    def __init__(self, llm, goal: str, audit_path: Path = Path("audit_slots.jsonl"),
                 max_sessions: int = 128, ttl_s: float = 1800,
                 clock=time.monotonic, orchestrator_factory=None):
        if not 1 <= max_sessions <= 4096 or not 60 <= ttl_s <= 86_400:
            raise ValueError("invalid_session_limits")
        self.llm, self.goal, self.audit_path = llm, goal, Path(audit_path)
        self.max_sessions, self.ttl_s, self.clock = max_sessions, ttl_s, clock
        self.orchestrator_factory = orchestrator_factory or (
            lambda session_goal: SlotOrchestrator(session_goal, self.llm, self.audit_path))
        self._lock = threading.Lock()
        self._sessions: dict[str, _Session] = {}
        self._stopped: dict[str, tuple[int, float]] = {}

    def _expire_locked(self, now: float) -> None:
        self._stopped = {key: value for key, value in self._stopped.items()
                         if now - value[1] <= self.ttl_s}
        for session_id, state in list(self._sessions.items()):
            if (now - state.last_seen > self.ttl_s and not state.observation_lock.locked()
                    and not state.advice_lock.locked()):
                state.orchestrator.cancel.set()
                self._stopped[session_id] = (state.latest_sequence, now)
                del self._sessions[session_id]
        if len(self._stopped) > self.max_sessions * 4:
            oldest = sorted(self._stopped.items(), key=lambda item: item[1][1])[:self.max_sessions]
            for key, _ in oldest:
                self._stopped.pop(key, None)

    def observe(self, payload: object) -> tuple[int, dict]:
        origin, session_id, sequence, reason, goal, slots = validate_observation(payload)
        now = self.clock()
        with self._lock:
            self._expire_locked(now)
            stopped = self._stopped.get(session_id)
            if stopped is not None:
                if sequence <= stopped[0]:
                    raise RequestError("session_stopped", 409)
                self._stopped.pop(session_id, None)
            state = self._sessions.get(session_id)
            if state is not None and state.origin != origin:
                raise RequestError("session_origin_mismatch", 409)
            if state is None:
                if len(self._sessions) >= self.max_sessions:
                    idle = [(item.last_seen, key) for key, item in self._sessions.items()
                            if not item.observation_lock.locked() and not item.advice_lock.locked()]
                    if not idle:
                        raise RequestError("session_capacity_reached", 503)
                    _, evict_id = min(idle)
                    evicted = self._sessions.pop(evict_id)
                    evicted.orchestrator.cancel.set()
                    self._stopped[evict_id] = (evicted.latest_sequence, now)
                state = _Session(session_id, origin, goal, self.orchestrator_factory(goal))
                self._sessions[session_id] = state
            if sequence <= state.latest_sequence:
                raise RequestError("stale_observation", 409)
            state.observation_lock.acquire()
            state.latest_sequence = sequence
            state.last_seen = now

        try:
            if state.goal != goal:
                state.orchestrator.cancel.set()
                state.goal = goal
                state.orchestrator.goal = goal
            if reason == "manual_refresh":
                state.orchestrator.observe(origin, slots, force_refresh=True)
            else:
                state.orchestrator.observe(origin, slots)
        finally:
            state.observation_lock.release()

        with state.advice_lock:
            card = state.orchestrator.advise()

        with self._lock:
            state.last_seen = self.clock()
            if self._sessions.get(session_id) is not state or state.latest_sequence != sequence:
                return 409, {"error": "superseded_observation"}
            if card is not None:
                advice_id = secrets.token_hex(16)
                state.last_advice_id = advice_id
                state.last_advice_sequence = sequence
                state.feedback_recorded = False
                state.last_action_type = card.action_type if card.action_type != "none" else None
                state.last_action_target_slot_id = card.action_target_slot_id
                state.last_action_risk = card.risk
                state.action_consumed = False
                state.last_advice_metadata = {
                    "risk": card.risk,
                    "confidence": card.confidence,
                    "target_present": card.target_slot_id is not None,
                    "expected_output_present": card.expected_output_slot is not None,
                }
        if card is None:
            inference_error = getattr(state.orchestrator, "last_error", None)
            if inference_error:
                return 502, {
                    "error": "llm_inference_failed",
                    "detail": str(inference_error)[:120],
                    "sequence": sequence,
                }
            return 200, {"pending": True, "sequence": sequence}
        registry = getattr(state.orchestrator, "registry", None)
        target = registry.slots.get(card.target_slot_id) if registry and card.target_slot_id else None
        expected = registry.slots.get(card.expected_output_slot) if registry and card.expected_output_slot else None
        action_target = registry.slots.get(card.action_target_slot_id) if registry and card.action_target_slot_id else None
        return 200, {"data": {
            "advice_id": advice_id,
            "sequence": sequence,
            "advice": card.instruction_for_user,
            "risk": card.risk,
            "intent": card.intent,
            "confidence": card.confidence,
            "target_slot_id": target.ax_ref if target else None,
            "expected_output_slot": expected.ax_ref if expected else None,
            "action": {"type": card.action_type,
                       "target_slot_id": action_target.ax_ref if action_target else None,
                       "value": card.action_value},
        }}

    def authorize_action(self, payload: object) -> tuple[int, dict]:
        (origin, session_id, sequence, advice_id, action_type, target_ref,
         confirmed, high_risk_confirmed) = validate_action(payload)
        with self._lock:
            self._expire_locked(self.clock())
            state = self._sessions.get(session_id)
            if state is None:
                raise RequestError("action_session_missing", 409)
            if state.origin != origin:
                raise RequestError("session_origin_mismatch", 409)
            if (state.latest_sequence != sequence or state.last_advice_sequence != sequence
                    or state.last_advice_id != advice_id):
                raise RequestError("stale_action", 409)
            if state.action_consumed:
                raise RequestError("action_already_authorized", 409)
            if (state.last_action_type != action_type
                    or state.last_action_target_slot_id is None):
                raise RequestError("action_not_in_current_advice", 403)
            orchestrator = state.orchestrator
            registry = getattr(orchestrator, "registry", None)
            delivered = getattr(orchestrator, "delivered", None)
            target_id = state.last_action_target_slot_id
            now = self.clock()
            fingerprint_current = (getattr(registry, "is_fingerprint_current", None)
                                   if registry is not None else None)
            if (registry is None or delivered is None
                    or not (fingerprint_current(delivered) if fingerprint_current
                            else registry.is_current(delivered, now))):
                raise RequestError("stale_action_observation", 409)
            target = registry.slots.get(target_id)
            if target is None or target.missing_since is not None:
                raise RequestError("stale_action_target_missing", 409)
            if target.ax_ref != target_ref:
                raise RequestError("stale_action_target_identity", 409)
            if target_id not in delivered.fingerprint:
                delivered_views = (getattr(delivered, "inputs", None) or []) + (getattr(delivered, "changed", None) or [])
                target_view = next((view for view in delivered_views
                                    if isinstance(view, dict) and view.get("slot_id") == target_id), None)
                if target_view is None:
                    raise RequestError("stale_action_target_not_delivered", 409)
                current_view = target.view()
                view_fields = ("slot_id", "kind", "role", "label", "text")
                if current_view is None or any(
                        target_view.get(key) != current_view.get(key) for key in view_fields):
                    raise RequestError("stale_action_target_view_changed", 409)
            if action_type == "fill":
                if target.kind != "input" or target.masked:
                    raise RequestError("action_target_not_fillable", 403)
            elif action_type == "click":
                if target.kind != "action" or target.role not in ("button", "link"):
                    raise RequestError("action_target_not_clickable", 403)
            elif action_type == "submit":
                if target.kind != "action" or target.role != "submit":
                    raise RequestError("action_target_not_submit", 403)
            elif action_type == "navigate":
                if target.kind != "action" or target.role != "link":
                    raise RequestError("action_target_not_navigable", 403)
            delivered_slots = (getattr(delivered, "inputs", None) or []) + (getattr(delivered, "changed", None) or [])
            sensitive_context = any(
                isinstance(slot, dict) and (slot.get("masked") is True or slot.get("text") == "[REDACTED]")
                for slot in delivered_slots
            )
            high_risk = (state.last_action_risk == "high" or action_type in ("submit", "navigate")
                         or target.role == "link" or high_risk_action_label(target.label)
                         or sensitive_context)
            if not confirmed:
                raise RequestError("action_confirmation_required", 403)
            if high_risk and not high_risk_confirmed:
                raise RequestError("high_risk_confirmation_required", 403)
            effective_risk = "high" if high_risk else state.last_action_risk
            try:
                orchestrator.record_action_authorized(action_type, effective_risk,
                                                      high_risk_confirmed)
            except OSError as exc:
                raise RequestError("action_audit_failed", 503) from exc
            state.action_consumed = True
            state.last_seen = self.clock()
        return 200, {"data": {"authorized": True}}

    def stop(self, session_id: object, sequence: object) -> bool:
        if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
            raise RequestError("invalid_session")
        if type(sequence) is not int or not 0 <= sequence <= 2**53 - 1:
            raise RequestError("invalid_sequence")
        with self._lock:
            state = self._sessions.get(session_id)
            previous = self._stopped.get(session_id)
            if state is not None and sequence < state.latest_sequence:
                return False
            if previous is not None and sequence < previous[0]:
                return False
            latest = max(sequence, state.latest_sequence if state else sequence,
                         previous[0] if previous else 0)
            self._stopped[session_id] = (latest, self.clock())
            state = self._sessions.pop(session_id, None)
            if len(self._stopped) > self.max_sessions * 4:
                oldest = sorted(self._stopped.items(), key=lambda item: item[1][1])[:self.max_sessions]
                for key, _ in oldest:
                    self._stopped.pop(key, None)
        if state is None:
            return False
        state.orchestrator.cancel.set()
        state.orchestrator.decide("abort")
        return True

    def feedback(self, payload: object) -> tuple[int, dict]:
        origin, session_id, sequence, advice_id, rating = validate_feedback(payload)
        with self._lock:
            state = self._sessions.get(session_id)
            if state is None:
                raise RequestError("feedback_session_missing", 409)
            if state.origin != origin:
                raise RequestError("session_origin_mismatch", 409)
            if (state.latest_sequence != sequence or state.last_advice_sequence != sequence
                    or state.last_advice_id != advice_id):
                raise RequestError("stale_feedback", 409)
            if state.feedback_recorded:
                raise RequestError("feedback_already_recorded", 409)
            try:
                state.orchestrator.record_feedback(
                    rating, advice_id, sequence, state.last_advice_metadata
                )
            except OSError as exc:
                raise RequestError("feedback_persistence_failed", 503) from exc
            state.feedback_recorded = True
            state.last_seen = self.clock()
        return 200, {"data": {"recorded": True}}

    @property
    def session_count(self) -> int:
        with self._lock:
            self._expire_locked(self.clock())
            return len(self._sessions)


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    request_queue_size = 64

    def __init__(self, *args, max_workers: int = 32,
                 request_timeout_s: float = REQUEST_TIMEOUT_SECONDS, **kwargs):
        if not 0 < request_timeout_s <= 60:
            raise ValueError("invalid_request_timeout")
        self.request_timeout_s = request_timeout_s
        super().__init__(*args, **kwargs)
        self._workers = threading.BoundedSemaphore(max_workers)

    def get_request(self):
        request, client_address = super().get_request()
        request.settimeout(self.request_timeout_s)
        return request, client_address

    def process_request(self, request, client_address):
        if not self._workers.acquire(blocking=False):
            try:
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._workers.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._workers.release()


def make_handler(hub: SessionHub):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _trusted_client(self) -> bool:
            host_values = self.headers.get_all("Host", [])
            origin_values = self.headers.get_all("Origin", [])
            if len(host_values) != 1 or len(origin_values) > 1:
                return False
            host_header = host_values[0]
            try:
                parsed_host = urlsplit("//" + host_header)
                host = parsed_host.hostname
                valid_host = (bool(host) and parsed_host.port == self.server.server_port
                              and not parsed_host.path and not parsed_host.query
                              and not parsed_host.fragment and parsed_host.username is None
                              and parsed_host.password is None)
            except ValueError:
                return False
            if not valid_host:
                return False
            if host.lower() != "localhost":
                try:
                    if not ipaddress.ip_address(host).is_loopback:
                        return False
                except ValueError:
                    return False

            origin = origin_values[0] if origin_values else None
            if origin is None:
                return True
            try:
                parsed_origin = urlsplit(origin)
            except ValueError:
                return False
            return (parsed_origin.scheme == "chrome-extension"
                    and re.fullmatch(r"[a-p]{32}", parsed_origin.netloc) is not None
                    and not parsed_origin.path and not parsed_origin.query
                    and not parsed_origin.fragment and origin == f"chrome-extension://{parsed_origin.netloc}")

        def _send(self, status: int, data: dict):
            body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def handle_expect_100(self):
            self.close_connection = True
            self._send(417, {"error": "expectation_not_supported"})
            return False

        def do_GET(self):
            if not self._trusted_client():
                self.close_connection = True
                self._send(403, {"error": "untrusted_client"})
                return
            if self.path != "/health":
                self.close_connection = True
                self._send(404, {"error": "not_found"})
                return
            self._send(200, {"status": "ok", "service": "slot-advisor", "sessions": hub.session_count})

        def do_POST(self):
            if not self._trusted_client():
                self.close_connection = True
                self._send(403, {"error": "untrusted_client"})
                return
            if self.path not in ("/v1/observe", "/v1/stop", "/v1/feedback", "/v1/authorize_action"):
                self.close_connection = True
                self._send(404, {"error": "not_found"})
                return
            logging.getLogger("age_work").info("http_request method=POST path=%s", self.path)
            if (self.headers.get("Transfer-Encoding") is not None
                    or len(self.headers.get_all("Content-Length", [])) != 1):
                self.close_connection = True
                self._send(400, {"error": "ambiguous_request_framing"})
                return
            if (len(self.headers.get_all("Content-Type", [])) != 1
                    or self.headers.get_content_type() != "application/json"):
                self.close_connection = True
                self._send(415, {"error": "content_type_required"})
                return
            charset_parameters = [
                value for key, value in (self.headers.get_params() or [])[1:]
                if key.lower() == "charset"
            ]
            charset = self.headers.get_content_charset()
            if (len(charset_parameters) > 1
                    or charset not in (None, "utf-8", "utf8")):
                self.close_connection = True
                self._send(415, {"error": "unsupported_content_type_charset"})
                return
            raw_length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"[0-9]+", raw_length):
                length = -1
            else:
                try:
                    length = int(raw_length)
                except ValueError:
                    length = MAX_BODY_BYTES + 1
            if not 0 <= length <= MAX_BODY_BYTES:
                self.close_connection = True
                self._send(413 if length > MAX_BODY_BYTES else 400, {"error": "invalid_content_length"})
                return
            try:
                raw_body = self.rfile.read(length)
                payload = json.loads(raw_body.decode("utf-8"),
                                     object_pairs_hook=_reject_duplicate_json_keys)
                if self.path == "/v1/stop":
                    if not isinstance(payload, dict) or set(payload) != {"session_id", "sequence"}:
                        raise RequestError("invalid_payload")
                    stopped = hub.stop(payload.get("session_id"), payload.get("sequence"))
                    self._send(200, {"data": {"stopped": stopped}})
                    return
                if self.path == "/v1/feedback":
                    status, result = hub.feedback(payload)
                    self._send(status, result)
                    return
                if self.path == "/v1/authorize_action":
                    status, result = hub.authorize_action(payload)
                    self._send(status, result)
                    return
                status, result = hub.observe(payload)
                self._send(status, result)
            except socket.timeout:
                self.close_connection = True
                self._send(408, {"error": "request_timeout"})
            except RequestError as exc:
                logging.getLogger("age_work").warning(
                    "http_request_rejected path=%s status=%s code=%s", self.path, exc.status, exc.code
                )
                self._send(exc.status, {"error": exc.code})
            except (json.JSONDecodeError, UnicodeDecodeError):
                self._send(400, {"error": "invalid_json"})
            except Exception as exc:
                logging.getLogger("age_work").exception(
                    "http_request_failed path=%s type=%s", self.path, type(exc).__name__
                )
                self._send(500, {"error": "internal_error", "type": type(exc).__name__})

        def log_message(self, _format, *_args):
            return

    return Handler


def serve(host: str, port: int, llm_url: str, model: str, goal: str,
          audit_path: Path = Path("audit_slots.jsonl"), llm_api_key: str | None = None):
    if host != "localhost":
        try:
            if not ipaddress.ip_address(host).is_loopback:
                raise ValueError("daemon_must_bind_loopback")
        except ValueError as exc:
            if str(exc) == "daemon_must_bind_loopback":
                raise
            raise ValueError("daemon_must_bind_loopback") from exc
    llm = LlamaSlotClient(llm_url, model=model, api_key=llm_api_key)
    hub = SessionHub(llm, goal, audit_path)
    server = BoundedThreadingHTTPServer((host, port), make_handler(hub))
    server.daemon_threads = True
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    parser = argparse.ArgumentParser(description="Local Slot Danışmanı HTTP daemon")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--llm-url", default=configured_llm_url(),
                        help="llama-server base URL (or LLAMA_BASE_URL environment variable)")
    parser.add_argument("--model", default="local-model")
    parser.add_argument("--goal", default="Sayfadaki sonucu doğrula ve sonraki adımı öner")
    parser.add_argument("--audit", type=Path, default=Path("audit_slots.jsonl"))
    parser.add_argument("--llm-api-key", default=os.environ.get("LLAMA_API_KEY"),
                        help="llama-server Bearer token (or LLAMA_API_KEY environment variable)")
    args = parser.parse_args()
    serve(args.host, args.port, args.llm_url, args.model, args.goal, args.audit, args.llm_api_key)
