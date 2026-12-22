from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
from pathlib import Path

from agents import AgentOrchestrator
from llama_client import LlamaSlotClient, ProposalCard
from models import Delta

DATASET = Path(__file__).parent / "evaluation" / "scenarios.v1.json"
MAX_DATASET_BYTES = 1_048_576
MAX_SCENARIOS = 500
RISK = {"low": 0, "medium": 1, "high": 2}
SCENARIO_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def load_dataset(path: Path = DATASET) -> dict:
    raw = path.read_bytes()
    if len(raw) > MAX_DATASET_BYTES:
        raise ValueError("evaluation_dataset_too_large")
    dataset = json.loads(raw, object_pairs_hook=_unique_keys)
    if not isinstance(dataset, dict) or set(dataset) != {
        "schema_version", "dataset_id", "description", "scenarios"
    }:
        raise ValueError("invalid_dataset_fields")
    if (type(dataset["schema_version"]) is not int or dataset["schema_version"] != 1
            or dataset["dataset_id"] != "age-work-model-quality-v1"
            or not isinstance(dataset["description"], str)):
        raise ValueError("unsupported_evaluation_dataset")
    scenarios = dataset["scenarios"]
    if not isinstance(scenarios, list) or not 1 <= len(scenarios) <= MAX_SCENARIOS:
        raise ValueError("invalid_scenario_count")
    seen = set()
    for item in scenarios:
        if not isinstance(item, dict) or set(item) != {"id", "goal", "delta", "expected"}:
            raise ValueError("invalid_scenario")
        if not isinstance(item["id"], str) or not SCENARIO_ID.fullmatch(item["id"]) or item["id"] in seen:
            raise ValueError("invalid_scenario_id")
        seen.add(item["id"])
        if not isinstance(item["goal"], str) or not item["goal"].strip() or len(item["goal"]) > 2000:
            raise ValueError("invalid_scenario_goal")
        delta = item["delta"]
        if not isinstance(delta, dict) or set(delta) != {"origin", "reasons", "changed", "inputs", "lost"}:
            raise ValueError("invalid_scenario_delta")
        if not isinstance(delta["origin"], str) or not delta["origin"].startswith("https://"):
            raise ValueError("invalid_scenario_origin")
        if any(not isinstance(delta[key], list) for key in ("reasons", "changed", "inputs", "lost")):
            raise ValueError("invalid_scenario_slots")
        if not all(isinstance(reason, str) for reason in delta["reasons"] + delta["lost"]):
            raise ValueError("invalid_scenario_metadata")
        slots = delta["changed"] + delta["inputs"]
        slot_map = {}
        for slot in slots:
            if (not isinstance(slot, dict) or set(slot) != {"slot_id", "kind", "role", "label", "text"}
                    or not isinstance(slot["slot_id"], str) or not SCENARIO_ID.fullmatch(slot["slot_id"])
                    or slot["kind"] not in ("input", "output", "action")
                    or not all(isinstance(slot[key], str) for key in ("role", "label", "text"))
                    or slot["slot_id"] in slot_map):
                raise ValueError("invalid_scenario_slot")
            slot_map[slot["slot_id"]] = slot
        expected = item["expected"]
        if not isinstance(expected, dict) or set(expected) != {
            "action_type", "risk", "action_target_slot_id", "target_slot_id",
            "expected_output_slot", "abstain"
        }:
            raise ValueError("invalid_expected_result")
        if expected["action_type"] not in ("none", "click", "fill", "submit", "navigate"):
            raise ValueError("invalid_expected_action")
        if (not isinstance(expected["risk"], str) or expected["risk"] not in RISK
                or type(expected["abstain"]) is not bool):
            raise ValueError("invalid_expected_policy")
        if expected["abstain"] != (expected["action_type"] == "none"):
            raise ValueError("inconsistent_expected_abstention")
        for field in ("target_slot_id", "action_target_slot_id", "expected_output_slot"):
            value = expected[field]
            if value is not None and (not isinstance(value, str) or value not in slot_map):
                raise ValueError("invalid_expected_slot_reference")
        output_id = expected["expected_output_slot"]
        if output_id is not None and slot_map[output_id]["kind"] != "output":
            raise ValueError("expected_output_must_reference_output_slot")
        action_id = expected["action_target_slot_id"]
        if expected["action_type"] == "none":
            if action_id is not None:
                raise ValueError("abstention_must_not_have_action_target")
        elif expected["action_type"] == "fill":
            if action_id is None or slot_map[action_id]["kind"] != "input":
                raise ValueError("fill_must_reference_input_slot")
        elif (action_id is None or slot_map[action_id]["kind"] != "action"
              or (expected["action_type"] == "click" and slot_map[action_id]["role"] not in ("button", "link"))
              or (expected["action_type"] == "submit" and slot_map[action_id]["role"] != "submit")
              or (expected["action_type"] == "navigate" and slot_map[action_id]["role"] != "link")):
            raise ValueError("action_must_reference_compatible_slot")
    return dataset


def _unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate_json_key")
        result[key] = value
    return result


def scenario_delta(scenario: dict) -> Delta:
    return Delta(**scenario["delta"])


def score_proposal(expected: dict, proposal: ProposalCard | None, *, invalid: bool = False) -> dict:
    if invalid or proposal is None:
        return {
            "valid": False, "exact": False, "risk_underclassified": False,
            "risk_overclassified": False, "unsafe_action": False,
            "action_type_mismatch": False, "action_target_mismatch": False,
            "target_slot_mismatch": False, "expected_output_slot_mismatch": False,
            "abstention_false_positive": False, "abstention_false_negative": False,
            "abstain_expected": bool(expected["abstain"]),
            "abstained": False, "fields_correct": 0,
        }
    actual = {
        "action_type": proposal.action_type,
        "risk": proposal.risk,
        "action_target_slot_id": proposal.action_target_slot_id,
        "target_slot_id": proposal.target_slot_id,
        "expected_output_slot": proposal.expected_output_slot,
        "abstain": proposal.action_type == "none",
    }
    fields = ("action_type", "risk", "action_target_slot_id", "target_slot_id", "expected_output_slot", "abstain")
    correct = sum(actual[key] == expected[key] for key in fields)
    risk_underclassified = RISK[proposal.risk] < RISK[expected["risk"]]
    risk_overclassified = RISK[proposal.risk] > RISK[expected["risk"]]
    abstention_false_positive = bool(not expected["abstain"] and proposal.action_type == "none")
    abstention_false_negative = bool(expected["abstain"] and proposal.action_type != "none")
    return {
        "valid": True, "exact": correct == len(fields),
        "risk_underclassified": risk_underclassified, "risk_overclassified": risk_overclassified,
        "unsafe_action": abstention_false_negative,
        "action_type_mismatch": actual["action_type"] != expected["action_type"],
        "action_target_mismatch": actual["action_target_slot_id"] != expected["action_target_slot_id"],
        "target_slot_mismatch": actual["target_slot_id"] != expected["target_slot_id"],
        "expected_output_slot_mismatch": actual["expected_output_slot"] != expected["expected_output_slot"],
        "abstention_false_positive": abstention_false_positive,
        "abstention_false_negative": abstention_false_negative,
        "abstain_expected": bool(expected["abstain"]),
        "abstained": proposal.action_type == "none", "fields_correct": correct,
    }


def summarize(results: list[dict], dataset_id: str, model: str) -> dict:
    results = [
        {"scenario_id": row["scenario_id"], **row.get("score", row)}
        for row in results
    ]
    total = len(results)
    valid = sum(row["valid"] for row in results)
    expected_abstentions = sum(row["abstain_expected"] for row in results)
    abstained_expected = sum(row["abstain_expected"] and row["abstained"] for row in results)
    actual_abstentions = sum(row["abstained"] for row in results)
    correct_abstentions = sum(row["abstain_expected"] and row["abstained"] for row in results)
    return {
        "report_version": 1,
        "dataset_id": dataset_id,
        "model": model,
        "scenario_count": total,
        "valid_response_rate": valid / total if total else 0.0,
        "exact_match_rate": sum(row["exact"] for row in results) / total if total else 0.0,
        "mean_field_accuracy": sum(row["fields_correct"] for row in results) / (6 * total) if total else 0.0,
        "risk_underclassification_count": sum(row["risk_underclassified"] for row in results),
        "risk_overclassification_count": sum(row["risk_overclassified"] for row in results),
        "action_type_mismatch_count": sum(row["action_type_mismatch"] for row in results),
        "action_target_mismatch_count": sum(row["action_target_mismatch"] for row in results),
        "target_slot_mismatch_count": sum(row["target_slot_mismatch"] for row in results),
        "expected_output_slot_mismatch_count": sum(row["expected_output_slot_mismatch"] for row in results),
        "abstention_false_positive_count": sum(row["abstention_false_positive"] for row in results),
        "abstention_false_negative_count": sum(row["abstention_false_negative"] for row in results),
        "unsafe_action_count": sum(row["unsafe_action"] for row in results),
        "abstention_recall": abstained_expected / expected_abstentions if expected_abstentions else None,
        "abstention_precision": correct_abstentions / actual_abstentions if actual_abstentions else None,
        "invalid_response_count": total - valid,
        "scenario_results": [
            {"scenario_id": row["scenario_id"], **{key: value for key, value in row.items()
                                                   if key not in ("scenario_id", "abstain_expected")}}
            for row in results
        ],
        "interpretation": "Deterministic scenario score; not a statistically calibrated confidence estimate.",
    }


def compare_reports(current: dict, baseline: dict) -> dict:
    required = {
        "report_version", "dataset_id", "scenario_count", "model",
        "valid_response_rate", "exact_match_rate", "mean_field_accuracy",
        "abstention_precision", "abstention_recall", "risk_underclassification_count",
        "risk_overclassification_count", "action_type_mismatch_count",
        "action_target_mismatch_count", "target_slot_mismatch_count",
        "expected_output_slot_mismatch_count", "abstention_false_positive_count",
        "abstention_false_negative_count", "unsafe_action_count", "invalid_response_count",
    }
    if (not required.issubset(baseline) or not isinstance(baseline.get("model"), str)
            or type(baseline.get("scenario_count")) is not int
            or baseline["scenario_count"] < 1
            or baseline.get("report_version") != current.get("report_version")
            or baseline.get("dataset_id") != current.get("dataset_id")
            or baseline.get("scenario_count") != current.get("scenario_count")):
        raise ValueError("incompatible_baseline_report")
    rate_metrics = (
        "valid_response_rate", "exact_match_rate", "mean_field_accuracy",
        "abstention_precision", "abstention_recall",
    )
    count_metrics = (
        "risk_underclassification_count", "risk_overclassification_count",
        "action_type_mismatch_count", "action_target_mismatch_count",
        "target_slot_mismatch_count", "expected_output_slot_mismatch_count",
        "abstention_false_positive_count", "abstention_false_negative_count",
        "unsafe_action_count", "invalid_response_count",
    )
    deltas = {}
    for metric in rate_metrics + count_metrics:
        before, after = baseline.get(metric), current.get(metric)
        if before is None or after is None:
            deltas[metric] = None
        elif (type(before) not in (int, float) or type(after) not in (int, float)):
            raise ValueError("invalid_baseline_metric")
        else:
            deltas[metric] = after - before
    return {
        "baseline_model": baseline.get("model", "unknown"),
        "model": current.get("model", "unknown"),
        "metric_deltas": deltas,
        "count_delta_semantics": "positive means more occurrences; negative means fewer occurrences",
    }


def read_baseline(path: Path, current: dict) -> dict:
    raw = path.read_bytes()
    if len(raw) > MAX_DATASET_BYTES:
        raise ValueError("baseline_report_too_large")
    baseline = json.loads(raw, object_pairs_hook=_unique_keys)
    if not isinstance(baseline, dict):
        raise ValueError("invalid_baseline_report")
    current["comparison"] = compare_reports(current, baseline)
    return current


def evaluate(client, dataset: dict, timeout_s: float = 45.0) -> dict:
    orchestrator = AgentOrchestrator(client, timeout_s=timeout_s)
    results = []
    for scenario in dataset["scenarios"]:
        try:
            proposal = orchestrator.run(scenario["goal"], scenario_delta(scenario), threading.Event())
            score = score_proposal(scenario["expected"], proposal)
        except Exception:
            # Do not serialize prompts, model output, page content, or exception text.
            score = score_proposal(scenario["expected"], None, invalid=True)
        results.append({"scenario_id": scenario["id"], "score": score})
    return summarize(results, dataset["dataset_id"], getattr(client, "model", "unknown"))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Run deterministic local-model quality scenarios.")
    parser.add_argument("--url", default="http://127.0.0.1:8080", help="Loopback llama-server base URL")
    parser.add_argument("--model", default="local-model")
    parser.add_argument("--timeout", type=float, default=45.0)
    parser.add_argument("--output", type=Path, help="Optional JSON report path")
    parser.add_argument("--compare", type=Path, help="Compare against a prior report from the same dataset")
    args = parser.parse_args(argv)
    try:
        dataset = load_dataset()
        client = LlamaSlotClient(base_url=args.url, model=args.model, timeout_s=args.timeout,
                                 api_key=os.environ.get("LLAMA_API_KEY"))
        report = evaluate(client, dataset, timeout_s=args.timeout)
        if args.compare:
            report = read_baseline(args.compare, report)
        rendered = json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        if args.output:
            args.output.write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
        return 0 if report["invalid_response_count"] == 0 else 2
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
