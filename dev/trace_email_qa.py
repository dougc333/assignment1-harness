"""Trace email_qa on the practice questions and say where each miss happened.

    uv run python dev/trace_email_qa.py          # first 5 questions
    uv run python dev/trace_email_qa.py --n 25   # all of them
    uv run python dev/trace_email_qa.py --ids q02 q05

This calls the grading model, so it costs money. Cached replies are free.
Development tool only: it lives outside cs329z_hw1, so it is not graded.

Stages:
    ok          right answer, and the support includes a gold email
    not_found   no search returned a gold email
    assembly    a gold email was returned, but the answer text was cut from
                the prompt
    answer      the evidence reached the model; the answer or support is wrong
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from cs329z_hw1 import adapters, data  # noqa: E402
from cs329z_hw1.llm import LM  # noqa: E402
from tests.helpers import contains_any, load_fixture  # noqa: E402


def trace_question(item: dict, archive: list, index, lm) -> dict:
    """Run one question, recording every search, prompt and reply."""
    searches: list[dict] = []
    prompts: list[str] = []
    replies: list[str] = []

    def search(query: str, k: int = 5) -> list:
        hits = [archive[i] for i, _ in adapters.run_bm25_search(index, query, k)]
        searches.append({"query": query, "ids": [e["id"] for e in hits]})
        return hits

    def recording_lm(messages):
        prompts.append(messages[-1]["content"])
        reply = lm(messages)
        replies.append(reply)
        return reply

    result = adapters.run_email_qa(item["question"], search, recording_lm)

    gold = set(item["support"])
    returned = {i for s in searches for i in s["ids"]}
    answer = result.get("answer")
    correct = answer is not None and contains_any(answer, item["answers"])
    supported = bool(gold & set(result.get("support") or []))
    found = sorted(gold & returned)

    if correct and supported:
        stage = "ok"
    elif not found:
        stage = "not_found"
    else:
        last_prompt = prompts[-1] if prompts else ""
        by_id = {e["id"]: e for e in archive if e["id"] in found}
        in_emails = any(
            contains_any(data.email_text(e), item["answers"]) for e in by_id.values()
        )
        in_prompt = any(f"[{i}]" in last_prompt for i in found) and (
            not in_emails or contains_any(last_prompt, item["answers"])
        )
        stage = "answer" if in_prompt else "assembly"

    return {
        "id": item["id"],
        "hops": item["hops"],
        "question": item["question"],
        "stage": stage,
        "answer": answer,
        "correct": correct,
        "supported": supported,
        "gold_returned": found,
        "searches": searches,
        "replies": replies,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--n", type=int, default=5, help="first N questions (default 5)")
    group.add_argument("--ids", nargs="+", help="only these question ids")
    args = parser.parse_args()

    items = load_fixture("email_qa.json")
    items = [x for x in items if x["id"] in args.ids] if args.ids else items[: args.n]
    if not items:
        parser.error("no questions match")

    archive = data.load_emails()
    index = adapters.run_bm25_build([data.email_text(e) for e in archive])
    lm = LM(tag="dev/trace_email_qa")

    rows = []
    for item in items:
        row = trace_question(item, archive, index, lm)
        rows.append(row)
        print(f"\n{row['id']} ({row['hops']}-hop) {row['stage'].upper()}: {row['question']}")
        for n, s in enumerate(row["searches"], 1):
            hit = sorted(set(item["support"]) & set(s["ids"]))
            print(f"    search {n}: {s['query']!r}" + (f"  <- found {', '.join(hit)}" if hit else ""))
        if row["stage"] != "ok":
            print(f"    answer: {row['answer']!r}")
            print(f"    last reply: {(row['replies'][-1] if row['replies'] else '')[:200]!r}")

    out = ROOT / "runs" / "trace_email_qa.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(rows, indent=2), encoding="utf-8")

    stages = Counter(r["stage"] for r in rows)
    print("\n" + "  ".join(f"{k}: {stages[k]}" for k in ("ok", "not_found", "assembly", "answer")))
    u = lm.usage()
    print(f"{u['calls']} model calls ({u['cached_calls']} cached), ${u['cost_usd']:.4f}")
    print(f"Full traces: {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
