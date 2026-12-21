from __future__ import annotations

from models import Delta, Slot, digest, excerpt_of, sensitive_label, sensitive_value


class SlotRegistry:
    """Seviye-tetikli uzlaştırma: `slots` = gözlenen durum, `baseline` = kullanıcıya
    ulaşmış durum. Delta ikisinin farkıdır; commit edilmeyen hiçbir değişim kaybolmaz."""

    def __init__(self, settle_s=0.8, max_wait_s=8.0, grace_s=1.5, outcome_timeout_s=10.0, max_slots=64):
        self.settle_s, self.max_wait_s = settle_s, max_wait_s
        self.grace_s, self.outcome_timeout_s, self.max_slots = grace_s, outcome_timeout_s, max_slots
        self.origin = ""
        self._seq = 0
        self._reset()

    def _reset(self):
        self.slots: dict[str, Slot] = {}
        self.baseline: dict[str, tuple[str, str]] = {}  # sid -> (digest, excerpt)
        self.submitted_at: float | None = None
        self.submitted: set[str] = set()
        self._secret_refs: set[str] = set()

    def _match(self, items):
        """Kimlik: (tür, rol, etiket). Önce ax_ref, sonra en yakın konum."""
        free = dict(self.slots)
        found = [None] * len(items)
        for exact in (True, False):
            for i, (kind, role, label, ref, box) in enumerate(items):
                if found[i]:
                    continue
                c = [s for s in free.values() if (s.kind, s.role, s.label) == (kind, role, label)
                     and (not exact or (ref and s.ax_ref == ref))]
                if c:
                    found[i] = min(c, key=lambda s: sum(abs(a - b) for a, b in zip(s.bbox, box)))
                    del free[found[i].slot_id]
        return found

    def observe(self, origin: str, raw_slots: list[dict], now: float) -> None:
        if origin != self.origin:  # origin'ler arası sızıntı yok
            self.origin = origin
            self._reset()
        items, raws = [], []
        for r in raw_slots[: self.max_slots]:
            if r.get("kind") not in ("input", "output"):
                continue  # bozuk tek bir slot tüm kareyi düşürmez
            name = str(r.get("name", ""))
            label = "[REDACTED]" if sensitive_value(name) else excerpt_of(name, 80, 0)[:80]
            box = tuple(r.get("bbox") or (0, 0, 0, 0))
            items.append((r["kind"], str(r.get("role_hint", "generic")), label, str(r.get("ax_ref", "")), box))
            raws.append(r)

        seen = set()
        for (kind, role, label, ref, box), r, slot in zip(items, raws, self._match(items)):
            if slot is None:
                self._seq += 1
                slot = Slot(f"s{self._seq}", kind, role, label, ref, box)
                self.slots[slot.slot_id] = slot
            value = str(r.get("value", ""))
            # Maske yapışkandır: bir kez hassas görülen alan açılmaz.
            secret = (slot.masked or ref in self._secret_refs or bool(r.get("sensitive"))
                      or sensitive_label(f"{role} {label}") or sensitive_value(value))
            if secret and ref:
                self._secret_refs.add(ref)
            d = digest(value)  # tam metin üzerinden, kesilmiş metin değil
            if d != slot.digest:
                slot.digest, slot.changed_at = d, now
            slot.masked, slot.excerpt = secret, "" if secret else excerpt_of(value)
            slot.ax_ref, slot.bbox, slot.missing_since = ref, box, None  # kaydırma olay değildir
            if d == self.baseline.get(slot.slot_id, (None,))[0]:
                slot.dirty_since = None
            elif slot.dirty_since is None:
                slot.dirty_since = now
            if r.get("submitted"):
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
                if (t := self.slots[sid].missing_since) is not None and now - t >= self.grace_s]

    def pending(self, now: float) -> Delta | None:
        changed, new_inputs, fp = [], False, {}
        for s in self.slots.values():
            if s.missing_since is not None or s.dirty_since is None:
                continue
            stable = now - s.changed_at >= self.settle_s
            if s.kind == "input":
                new_inputs |= stable and s.slot_id not in self.baseline
            elif stable or now - s.dirty_since >= self.max_wait_s:
                prev = self.baseline.get(s.slot_id, ("", ""))[1]
                changed.append({**s.view(), "before": "[REDACTED]" if s.masked else prev, "streaming": not stable})
                if stable:  # sürekli akan alan çıkarımı bayatlatmasın
                    fp[s.slot_id] = s.digest
        lost = self._lost(now)
        timed_out = self.submitted_at is not None and now - self.submitted_at >= self.outcome_timeout_s
        reasons = [name for name, hit in (("OUTCOME_OBSERVED", changed), ("SLOT_LOST", lost),
                   ("NEW_INPUT", new_inputs), ("NO_OUTCOME", timed_out and not changed)) if hit]
        if not reasons:
            return None  # taslak yazımı ve kaydırma modele gitmez
        inputs = []
        for s in self.slots.values():
            if s.kind == "input" and s.missing_since is None:
                inputs.append({**s.view(), "submitted": s.slot_id in self.submitted})
                fp[s.slot_id] = s.digest
        sent = {v["slot_id"]: (self.slots[v["slot_id"]].digest, self.slots[v["slot_id"]].excerpt)
                for v in changed + inputs}
        return Delta(self.origin, reasons, changed, inputs, lost, fp, sent)

    def is_current(self, delta: Delta, now: float) -> bool:
        return (delta.origin == self.origin
                and all((s := self.slots.get(i)) is not None and s.digest == d and s.missing_since is None
                        for i, d in delta.fingerprint.items())
                and all(i in self.slots and self.slots[i].missing_since is not None for i in delta.lost))

    def commit(self, delta: Delta) -> None:
        for sid, version in delta.sent.items():
            s = self.slots.get(sid)
            if s:  # güncel değil, modelin gerçekten gördüğü sürüm onaylanır
                self.baseline[sid] = version
                s.dirty_since = None if s.digest == version[0] else s.changed_at
        for sid in delta.lost:
            self.baseline.pop(sid, None)
            self.slots.pop(sid, None)
        if delta.changed or "NO_OUTCOME" in delta.reasons:
            self.submitted_at, self.submitted = None, set()
