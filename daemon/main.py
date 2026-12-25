from __future__ import annotations

import argparse
import os
import threading
import time
from typing import Protocol

from llama_client import LlamaSlotClient, ProposalCard
from orchestrator import SlotOrchestrator


class Observer(Protocol):
    def poll(self) -> tuple[str, list[dict]]: ...


class DemoObserver:
    """Sentetik sayfa. Gerçek CDP / AT-SPI2 adaptörü aynı poll() arayüzünü uygular."""

    def __init__(self):
        self.start = time.monotonic()

    def poll(self):
        done = time.monotonic() - self.start > 3
        return "https://example.local", [
            {"kind": "input", "role_hint": "search", "name": "Search", "ax_ref": "a1", "value": "llama.cpp"},
            {"kind": "input", "role_hint": "password", "name": "Password", "ax_ref": "a2", "value": "gizli123"},
            {"kind": "output", "role_hint": "status", "name": "Results", "ax_ref": "a3",
             "value": "18 results" if done else "Loading"},
        ]


class FakeLLM:
    def propose(self, goal, delta, cancel):
        return ProposalCard("Sonuçları doğrula", None, "low", 1.0, f"Olay: {', '.join(delta.reasons)}", None)


def run(observer: Observer, orch: SlotOrchestrator, period_s=0.25):
    def watch():
        while not orch.stopped:
            try:
                orch.observe(*observer.poll())
            except Exception as exc:
                print("gözlemci hatası:", type(exc).__name__)
            time.sleep(period_s)

    threading.Thread(target=watch, daemon=True).start()
    keys = {"m": "manual_done", "o": "override", "d": "dismiss", "q": "abort"}
    while not orch.stopped:
        card = orch.advise()
        if card is None:
            time.sleep(period_s)
            continue
        slot = orch.registry.slots.get(card.target_slot_id)
        print(f"\nÖneri: {card.intent} | Hedef: {slot.label if slot else '-'} | "
              f"Risk: {card.risk} | Güven: {card.confidence:.2f}\n  {card.instruction_for_user}")
        answer = input("  [m=tamam, o=farklı yaptım, d=reddet, q=çık]: ").strip().lower()
        if not orch.decide(keys.get(answer, "dismiss")):  # bilinmeyen girdi onay sayılmaz
            print("  Not: ekran bu kart üretildikten sonra değişti.")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8080")
    ap.add_argument("--fake", action="store_true", help="llama-server olmadan dene")
    ap.add_argument("--goal", default="Arama yap ve sonuç listesini doğrula")
    a = ap.parse_args()
    try:
        api_key = os.environ.get("LLAMA_API_KEY")
        client = FakeLLM() if a.fake else LlamaSlotClient(a.url, api_key=api_key)
        run(DemoObserver(), SlotOrchestrator(a.goal, client))
    except (KeyboardInterrupt, EOFError):
        pass
