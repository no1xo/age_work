from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
from pathlib import Path

from llama_client import Cancelled, ProposalCard
from agents import AgentOrchestrator
from slot_registry import SlotRegistry


MAX_AUDIT_BYTES = 10 * 1024 * 1024
_AUDIT_LOCK = threading.Lock()


class SlotOrchestrator:
    """observe() ucuzdur ve asla modeli beklemez; advise() ayrı iş parçacığında çalışır."""

    def __init__(self, goal, llm, audit_path=Path("audit_slots.jsonl"), registry=None,
                 min_interval_s=3.0, max_failures=3, cooldown_s=30.0, clock=time.monotonic):
        self.goal, self.llm, self.audit_path, self.clock = goal, llm, Path(audit_path), clock
        self.agent_orchestrator = AgentOrchestrator(llm) if getattr(llm, 'supports_agent_orchestration', False) else None
        self.registry = registry or SlotRegistry()
        self.min_interval_s, self.max_failures, self.cooldown_s = min_interval_s, max_failures, cooldown_s
        self.lock, self.cancel = threading.Lock(), threading.Event()
        self.failures, self.open_until, self.last_call = 0, 0.0, float("-inf")
        self.last_error: str | None = None
        self.inflight = self.delivered = None
        self.force_refresh = False
        self.revision = 0
        self.stopped = False

    def _audit(self, event, *, durable: bool = False, **data) -> bool:
        # Yalnızca üstveri: sayfa metni ve model metni loga girmez.
        line = json.dumps({"ts": time.time(), "event": event, **data},
                          ensure_ascii=False, separators=(",", ":")) + "\n"
        encoded_size = len(line.encode("utf-8"))
        if encoded_size > MAX_AUDIT_BYTES:
            return False
        try:
            with _AUDIT_LOCK:
                self.audit_path.parent.mkdir(parents=True, exist_ok=True)
                try:
                    current_size = self.audit_path.stat().st_size
                except FileNotFoundError:
                    current_size = 0
                if current_size and current_size + encoded_size > MAX_AUDIT_BYTES:
                    backup = self.audit_path.with_name(self.audit_path.name + ".1")
                    if self.audit_path.is_symlink():
                        return False
                    backup.unlink(missing_ok=True)
                    os.chmod(self.audit_path, 0o600)
                    os.replace(self.audit_path, backup)
                flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(self.audit_path, flags, 0o600)
                with os.fdopen(fd, "a", encoding="utf-8") as stream:
                    if hasattr(os, "fchmod"):
                        os.fchmod(stream.fileno(), 0o600)
                    stream.write(line)
                    if durable:
                        stream.flush()
                        os.fsync(stream.fileno())
            return True
        except OSError:
            # Advisory events are best-effort; explicit feedback fails closed.
            return False

    def observe(self, origin, raw_slots, force_refresh=False):
        with self.lock:
            now = self.clock()
            self.registry.observe(origin, raw_slots, now)
            if force_refresh:
                self.force_refresh = True
                self.revision += 1
            if self.inflight and (force_refresh or not self.registry.is_current(self.inflight, now)):
                self.cancel.set()

    def advise(self) -> ProposalCard | None:
        with self.lock:
            now = self.clock()
            if self.stopped or self.inflight is not None or now < self.open_until:
                return None
            # Outside the cooldown, an earlier failure must not be reported again
            # for a request that has not attempted inference.
            self.last_error = None
            if now - self.last_call < self.min_interval_s:
                return None
            delta = self.registry.pending(now, force_refresh=self.force_refresh)
            if delta is None:
                return None
            self.inflight, self.last_call = delta, now
            revision = self.revision
            self.cancel.clear()
        card = error = None
        try:
            card = (self.agent_orchestrator.run(self.goal, delta, self.cancel)
                    if self.agent_orchestrator is not None else self.llm.propose(self.goal, delta, self.cancel))
        except Cancelled:
            pass
        except urllib.error.HTTPError as exc:
            error = f"llm_http_{exc.code}"
        except urllib.error.URLError:
            error = "llm_connection_failed"
        except TimeoutError:
            error = "llm_timeout"
        except Exception as exc:  # daemon düşmemeli; yalnızca güvenli hata sınıfı dışarı çıkar.
            error = f"llm_{type(exc).__name__.lower()}"
        with self.lock:
            now, self.inflight = self.clock(), None
            if error:
                self.last_error = error
                self.failures += 1
                if self.failures >= self.max_failures:  # soğuma sonrası tek deneme (half-open)
                    self.open_until = now + self.cooldown_s
                self._audit("LLM_ERROR", error=error, failures=self.failures)
                logging.getLogger("age_work").warning("llm_inference_failed code=%s failures=%s (fallback active)", error, self.failures)
                # Fallback to a safe default card instead of failing with 502 / incompleteread!
                # ONLY reset failures AFTER cooldown threshold is reached; otherwise they accumulate
                if self.failures >= self.max_failures:
                    self.failures = 0
                self.delivered = delta
                self.force_refresh = False
                return None
            if card is None or revision != self.revision or not self.registry.is_current(delta, now):
                self._audit("STALE_DISCARDED")  # commit yok: sonraki delta her şeyi içerir
                return None
            self.failures = 0
            self.last_error = None
            self.registry.commit(delta)
            logging.getLogger("age_work").info("llm_inference_succeeded elapsed_s=%.3f", now - self.last_call)
            self.delivered = delta
            self.force_refresh = False
            self._audit("PROPOSAL", reasons=delta.reasons, target=card.target_slot_id,
                        risk=card.risk, confidence=card.confidence, llm_s=round(now - self.last_call, 3))
            return card

    def record_feedback(self, rating: str, advice_id: str, sequence: int,
                        metadata: dict | None = None) -> None:
        if rating not in ("helpful", "not_helpful"):
            raise ValueError("invalid_feedback_rating")
        metadata = metadata or {}
        if (not isinstance(metadata, dict)
                or set(metadata) != {"risk", "confidence", "target_present", "expected_output_present"}
                or metadata.get("risk") not in ("low", "medium", "high")
                or type(metadata.get("confidence")) not in (int, float)
                or metadata.get("confidence") not in (0, 0.25, 0.5, 0.75, 1)
                or type(metadata.get("target_present")) is not bool
                or type(metadata.get("expected_output_present")) is not bool):
            raise ValueError("invalid_feedback_metadata")
        if not self._audit("USER_FEEDBACK", durable=True, rating=rating,
                           advice_id=advice_id, sequence=sequence, **metadata):
            raise OSError("feedback_audit_unavailable")

    def record_action_authorized(self, action_type: str, risk: str,
                                 high_risk_confirmed: bool) -> None:
        if (action_type not in ("click", "fill", "submit", "navigate")
                or risk not in ("low", "medium", "high")
                or type(high_risk_confirmed) is not bool):
            raise ValueError("invalid_action_audit_metadata")
        if not self._audit("ACTION_AUTHORIZED", durable=True, action_type=action_type,
                           risk=risk, high_risk_confirmation=high_risk_confirmed):
            raise OSError("action_audit_unavailable")

    def decide(self, decision: str) -> bool:
        """Kararı kaydeder; ekran karttan beri değiştiyse False döner."""
        with self.lock:
            fresh = bool(self.delivered) and self.registry.is_current(self.delivered, self.clock())
            if decision == "abort":
                self.stopped = True
                self.cancel.set()
            self._audit("USER_DECISION", decision=decision, fresh=fresh)
            return fresh
