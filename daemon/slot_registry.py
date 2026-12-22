from __future__ import annotations

import math
from urllib.parse import urlsplit

from models import Delta, Slot, digest, excerpt_of, sensitive_label, sensitive_value


class SlotRegistry:
    """Bounded, origin-scoped state reconciliation for observed browser slots."""

    def __init__(self, settle_s=0.8, max_wait_s=8.0, grace_s=1.5, outcome_timeout_s=10.0, max_slots=64):
        if not (0 < settle_s <= max_wait_s and 0 <= grace_s <= 60 and 0 < outcome_timeout_s <= 300):
            raise ValueError("invalid_timing_configuration")
        if not 1 <= max_slots <= 256:
            raise ValueError("invalid_max_slots")
        self.settle_s, self.max_wait_s = settle_s, max_wait_s
        self.grace_s, self.outcome_timeout_s, self.max_slots = grace_s, outcome_timeout_s, max_slots
        self.origin = ""
        self._seq = 0
        self._reset()

    def _reset(self):
        self.slots: dict[str, Slot] = {}
        self.baseline: dict[str, tuple[str, str]] = {}
        self.submitted_at: float | None = None
        self.submitted: set[str] = set()
        self._secret_refs: set[str] = set()

    @staticmethod
    def _origin(value: str) -> str:
        if not isinstance(value, str) or len(value) > 2048:
            raise ValueError("invalid_origin")
        parsed = urlsplit(value)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("invalid_origin")
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            raise ValueError("origin_must_not_contain_path")
        return f"{parsed.scheme}://{parsed.netloc}".lower()

    @staticmethod
    def _slot(raw):
        if not isinstance(raw, dict) or raw.get("kind") not in ("input", "output", "action"):
            return None
        role, ref, name, value = (raw.get("role_hint", "generic"), raw.get("ax_ref", ""),
                                  raw.get("name", ""), raw.get("value", ""))
        if not all(isinstance(v, str) for v in (role, ref, name, value)):
            return None
        if len(role) > 80 or len(ref) > 256 or len(name) > 4096 or len(value) > 100_000:
            return None
        box = raw.get("bbox", (0, 0, 0, 0))
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            return None
        if any(type(v) not in (int, float) or not math.isfinite(v) or abs(v) > 10_000_000 for v in box):
            return None
        return raw["kind"], role, name, ref, tuple(float(v) for v in box), value, raw

    def _match(self, items):
        free = dict(self.slots)
        found = [None] * len(items)
        for exact in (True, False):
            for i, (kind, role, label, ref, box, _, _) in enumerate(items):
                if found[i] is not None:
                    continue
                candidates = [slot for slot in free.values()
                              if (slot.kind, slot.role, slot.label) == (kind, role, label)
                              and (not exact or (ref and slot.ax_ref == ref))]
                if candidates:
                    found[i] = min(candidates, key=lambda slot: sum(abs(a-b) for a,b in zip(slot.bbox, box)))
                    del free[found[i].slot_id]
        return found

    def observe(self, origin: str, raw_slots: list[dict], now: float) -> None:
        origin = self._origin(origin)
        if type(now) not in (int, float) or not math.isfinite(now):
            raise ValueError("invalid_observation_time")
        if not isinstance(raw_slots, list):
            raise ValueError("invalid_slots")
        if origin != self.origin:
            self.origin = origin
            self._reset()

        items = [item for raw in raw_slots[:self.max_slots]
                 if (item := self._slot(raw)) is not None]
        seen = set()
        for item, slot in zip(items, self._match(items)):
            kind, role, name, ref, box, value, raw = item
            label = "[REDACTED]" if sensitive_value(name) else excerpt_of(name, 80, 0)[:80]
            if slot is None:
                self._seq += 1
                slot = Slot(f"s{self._seq}", kind, role, label, ref, box)
                self.slots[slot.slot_id] = slot
            secret = (slot.masked or (bool(ref) and ref in self._secret_refs)
                      or bool(raw.get("sensitive"))
                      or sensitive_label(f"{role} {label}") or sensitive_value(value))
            if secret and ref:
                self._secret_refs.add(ref)
            value_digest = digest(value)
            if value_digest != slot.digest:
                slot.digest, slot.changed_at = value_digest, now
            slot.masked = secret
            slot.excerpt = "" if secret else excerpt_of(value)
            slot.ax_ref, slot.bbox, slot.missing_since = ref, box, None
            if value_digest == self.baseline.get(slot.slot_id, (None,))[0]:
                slot.dirty_since = None
            elif slot.dirty_since is None:
                slot.dirty_since = now
            if raw.get("submitted"):
                self.submitted.add(slot.slot_id)
                self.submitted_at = now
            seen.add(slot.slot_id)

        for sid, slot in list(self.slots.items()):
            if sid not in seen:
                slot.missing_since = now if slot.missing_since is None else slot.missing_since
                if sid not in self.baseline and now - slot.missing_since >= self.grace_s:
                    del self.slots[sid]

    def _lost(self, now):
        return [sid for sid in self.baseline
                if sid in self.slots and self.slots[sid].missing_since is not None
                and now - self.slots[sid].missing_since >= self.grace_s]

    def pending(self, now: float, force_refresh: bool = False) -> Delta | None:
        changed, new_inputs, fp = [], False, {}
        for slot in self.slots.values():
            if slot.missing_since is not None or (slot.dirty_since is None and not force_refresh):
                continue
            stable = force_refresh or now - slot.changed_at >= self.settle_s
            if slot.kind == "input":
                new_inputs |= stable and slot.slot_id not in self.baseline
            elif stable or now - slot.dirty_since >= self.max_wait_s:
                previous = self.baseline.get(slot.slot_id, ("", ""))[1]
                changed.append({**slot.view(), "before": "[REDACTED]" if slot.masked else previous,
                                "streaming": not stable})
                if stable:
                    fp[slot.slot_id] = slot.digest
        lost = self._lost(now)
        timed_out = self.submitted_at is not None and now - self.submitted_at >= self.outcome_timeout_s
        reasons = [name for name, hit in (("OUTCOME_OBSERVED", changed), ("SLOT_LOST", lost),
                   ("NEW_INPUT", new_inputs), ("NO_OUTCOME", timed_out and not changed),
                   ("MANUAL_REFRESH", force_refresh)) if hit]
        if not reasons:
            return None
        inputs = []
        for slot in self.slots.values():
            if slot.kind == "input" and slot.missing_since is None:
                inputs.append({**slot.view(), "submitted": slot.slot_id in self.submitted})
                fp[slot.slot_id] = slot.digest
        sent = {view["slot_id"]: (self.slots[view["slot_id"]].digest,
                                  self.slots[view["slot_id"]].excerpt)
                for view in changed + inputs}
        return Delta(self.origin, reasons, changed, inputs, lost, fp, sent)

    def is_fingerprint_current(self, delta: Delta) -> bool:
        return (delta.origin == self.origin
                and all((slot := self.slots.get(sid)) is not None
                        and slot.digest == value and slot.missing_since is None
                        for sid, value in delta.fingerprint.items()))

    def is_current(self, delta: Delta, now: float) -> bool:
        return (self.is_fingerprint_current(delta)
                and all(sid in self.slots and self.slots[sid].missing_since is not None
                        for sid in delta.lost))

    def commit(self, delta: Delta) -> None:
        for sid, version in delta.sent.items():
            slot = self.slots.get(sid)
            if slot:
                self.baseline[sid] = version
                slot.dirty_since = None if slot.digest == version[0] else slot.changed_at
        for sid in delta.lost:
            self.baseline.pop(sid, None)
            self.slots.pop(sid, None)
        if delta.changed or "NO_OUTCOME" in delta.reasons:
            self.submitted_at, self.submitted = None, set()
