import json
import unittest

from llama_client import build_schema, parse_card
from models import Delta


class LlamaClientValidationTests(unittest.TestCase):
    def setUp(self):
        self.delta = Delta(
            origin="https://example.test",
            reasons=["OUTCOME_OBSERVED"],
            changed=[{"slot_id": "s1", "label": "Results", "text": "Found 3 items"}],
            inputs=[],
            lost=[],
        )

    def card(self, **overrides):
        value = {
            "intent": "Sonuçları kontrol et",
            "target_slot_id": "s1",
            "risk": "low",
            "confidence": 0.9,
            "instruction_for_user": "İlk sonucu doğrula",
            "expected_output_slot": None,
        }
        value.update(overrides)
        return json.dumps(value)

    def test_schema_limits_slot_references(self):
        schema = build_schema(["s1"])
        self.assertEqual(schema["properties"]["target_slot_id"]["enum"], ["s1", None])
        self.assertFalse(schema["additionalProperties"])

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

    def test_sensitive_target_forces_high_risk(self):
        delta = Delta(
            origin=self.delta.origin, reasons=self.delta.reasons,
            changed=[{"slot_id": "s1", "label": "Password", "text": "[REDACTED]"}],
            inputs=[], lost=[]
        )
        card = parse_card(self.card(risk="low"), delta)
        self.assertEqual(card.risk, "high")


if __name__ == "__main__":
    unittest.main()
