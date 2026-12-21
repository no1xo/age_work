import threading
import unittest
from dataclasses import dataclass
from agents import AgentOrchestrator
from llama_client import Cancelled, ProposalCard

@dataclass
class FakeDelta:
    revision: int = 1

class FakeModel:
    def __init__(self, responses):
        self.responses = list(responses)
        self.goals = []
    def propose(self, goal, delta, cancel):
        self.goals.append(goal)
        if cancel.is_set():
            raise Cancelled
        return self.responses.pop(0)

def card(intent, instruction, risk="low", action_type="none"):
    return ProposalCard(intent, None, risk, 1.0, instruction, None, action_type, None, None)

class AgentOrchestratorTests(unittest.TestCase):
    def test_planner_then_worker_and_worker_is_only_action_source(self):
        model = FakeModel([card("Find search field", "Inspect visible search field"),
            ProposalCard("Fill search", None, "low", 1.0, "Fill observed field", None, "fill", "slot-1", "query")])
        result = AgentOrchestrator(model).run("Search for a product", FakeDelta(), threading.Event())
        self.assertEqual(len(model.goals), 2)
        self.assertIn("AGENT_ROLE=PLANNER", model.goals[0])
        self.assertIn("AGENT_ROLE=WORKER", model.goals[1])
        self.assertIn("PLANNER_NEXT_STEP=Inspect visible search field", model.goals[1])
        self.assertEqual((result.action_type, result.action_target_slot_id), ("fill", "slot-1"))

    def test_planner_cannot_emit_browser_action(self):
        model = FakeModel([card("Do action", "Click now", action_type="click")])
        with self.assertRaisesRegex(ValueError, "planner_must_not_emit_browser_action"):
            AgentOrchestrator(model).run("Do task", FakeDelta(), threading.Event())
        self.assertEqual(len(model.goals), 1)

    def test_planner_high_risk_cannot_be_downgraded_by_worker(self):
        model = FakeModel([card("Submit form", "Submit after confirmation", risk="high"),
            ProposalCard("Submit", None, "low", 1.0, "Submit observed form", None, "submit", "slot-2", None)])
        result = AgentOrchestrator(model).run("Submit the form", FakeDelta(), threading.Event())
        self.assertEqual(result.risk, "high")

    def test_cancel_between_agents_prevents_worker_call(self):
        class CancellingModel(FakeModel):
            def propose(self, goal, delta, cancel):
                result = super().propose(goal, delta, cancel)
                cancel.set()
                return result
        model = CancellingModel([card("Plan", "Inspect")])
        with self.assertRaises(Cancelled):
            AgentOrchestrator(model).run("Task", FakeDelta(), threading.Event())
        self.assertEqual(len(model.goals), 1)

if __name__ == "__main__":
    unittest.main()
