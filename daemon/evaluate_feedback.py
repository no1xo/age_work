from __future__ import annotations

import argparse
import json
import re
from collections import Counter
from pathlib import Path

ADVICE_ID = re.compile(r"^[a-f0-9]{32}$")
CONFIDENCE_LEVELS = (0, 0.25, 0.5, 0.75, 1)
METADATA_FIELDS = {
    "risk", "confidence", "target_present", "expected_output_present",
}
MAX_AUDIT_FILE_BYTES = 20 * 1024 * 1024
MAX_AUDIT_LINE_BYTES = 8 * 1024


def _reject_duplicate_json_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate_json_key")
        result[key] = value
    return result


def summarize_feedback(path: Path) -> dict:
    ratings = Counter()
    by_risk = Counter()
    by_confidence = Counter()
    seen_ids = set()
    legacy = invalid = 0

    sources = [
        candidate for candidate in (path.with_name(path.name + ".1"), path)
        if candidate.exists()
    ]
    if not sources:
        raise FileNotFoundError(path)
    for source in sources:
        if source.stat().st_size > MAX_AUDIT_FILE_BYTES:
            raise ValueError(f"audit_file_too_large: {source.name}")
        with source.open("rb") as stream:
            for raw_line in stream:
                if len(raw_line) > MAX_AUDIT_LINE_BYTES:
                    invalid += 1
                    continue
                try:
                    event = json.loads(raw_line.decode("utf-8"),
                                       object_pairs_hook=_reject_duplicate_json_keys)
                except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
                    invalid += 1
                    continue
                if not isinstance(event, dict) or event.get("event") != "USER_FEEDBACK":
                    continue

                advice_id = event.get("advice_id")
                sequence = event.get("sequence")
                rating = event.get("rating")
                if (not isinstance(advice_id, str) or not ADVICE_ID.fullmatch(advice_id)
                        or type(sequence) is not int or sequence < 1
                        or rating not in ("helpful", "not_helpful")
                        or advice_id in seen_ids):
                    invalid += 1
                    continue
                seen_ids.add(advice_id)

                present = METADATA_FIELDS.intersection(event)
                if not present:
                    legacy += 1
                elif (present != METADATA_FIELDS
                      or event.get("risk") not in ("low", "medium", "high")
                      or type(event.get("confidence")) not in (int, float)
                      or event.get("confidence") not in CONFIDENCE_LEVELS
                      or type(event.get("target_present")) is not bool
                      or type(event.get("expected_output_present")) is not bool):
                    invalid += 1
                    continue
                else:
                    by_risk[event["risk"]] += 1
                    by_confidence[str(event["confidence"])] += 1
                ratings[rating] += 1

    total = ratings["helpful"] + ratings["not_helpful"]
    return {
        "total_feedback": total,
        "helpful": ratings["helpful"],
        "not_helpful": ratings["not_helpful"],
        "helpful_rate": round(ratings["helpful"] / total, 4) if total else None,
        "legacy_unclassified": legacy,
        "invalid_or_duplicate": invalid,
        "by_risk": dict(sorted(by_risk.items())),
        "by_confidence": dict(sorted(by_confidence.items())),
    }

def main() -> None:
    parser = argparse.ArgumentParser(
        description="Aggregate privacy-minimal Slot Danışmanı feedback events."
    )
    parser.add_argument("audit_file", nargs="?", type=Path, default=Path("audit_slots.jsonl"))
    args = parser.parse_args()
    try:
        result = summarize_feedback(args.audit_file)
    except OSError as exc:
        parser.error(f"cannot read audit file: {exc}")
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
