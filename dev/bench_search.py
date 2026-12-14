"""Benchmark BM25 search against agentic search, for time and correctness.

    uv run python dev/bench_search.py                     # free: no model calls
    uv run python dev/bench_search.py --llm               # paid: adds the model setups
    uv run python dev/bench_search.py --llm --n 5 --runs 1

Setups
    bm25          free  one BM25 search, retrieval only
    rg_keywords   free  rg for each word of the question, retrieval only
    bm25_oneshot  paid  one BM25 search, one answer
    bm25_agentic  paid  your email_qa: up to 3 BM25 searches
    rg_agentic    paid  the model writes rg patterns and reads emails

Results go to dev/bench_ui/public/results.json for the React page.
Development tool only: it lives outside cs329z_hw1, so it is not graded.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "dev")]

import rg_search  # noqa: E402
from cs329z_hw1 import adapters, data  # noqa: E402
from cs329z_hw1.llm import LM  # noqa: E402
from cs329z_hw1.pipelines import email_qa  # noqa: E402
from tests.helpers import contains_any, load_fixture  # noqa: E402

OUTPUT = ROOT / "dev" / "bench_ui" / "public" / "results.json"
TOP_K = 8
TIMING_REPEATS = 5

SETUPS = {
    "bm25": {"label": "BM25 search", "paid": False},
    "rg_keywords": {"label": "rg keywords", "paid": False},
    "bm25_oneshot": {"label": "BM25 one-shot", "paid": True},
    "bm25_agentic": {"label": "BM25 agentic", "paid": True},
    "rg_agentic": {"label": "rg agentic", "paid": True},
}


def retrieval_row(setup: str, item: dict, archive: list, index) -> dict:
    """Time one model-free search and check whether it found a gold email."""
    times = []
    for _ in range(TIMING_REPEATS):
        start = time.perf_counter()
        if setup == "bm25":
            ids = [archive[i]["id"] for i, _ in adapters.run_bm25_search(index, item["question"], TOP_K)]
        else:
            ids = rg_search.keyword_search(item["question"], TOP_K, len(archive))
        times.append(time.perf_counter() - start)
    found = [i for i in ids if i in item["support"]]
    seconds = statistics.median(times)
    return {
        "stage": "found" if found else "not_found",
        "gold_rank": ids.index(found[0]) + 1 if found else None,
        "total_s": seconds,
        "search_s": seconds,
        "model_s": 0.0,
        "model_calls": 0,
        "cost_usd": 0.0,
        "answer": None,
        "steps": [{"tool": setup, "input": item["question"], "hits": len(ids), "gold": found}],
    }


def answer_row(setup: str, item: dict, archive: list, index, lm) -> dict:
    """Run one setup that uses the model, timing search and model separately."""
    steps: list[dict] = []
    spent = {"search": 0.0, "model": 0.0, "calls": 0}
    cost_before = getattr(lm, "cost_usd", 0.0)

    def timed_lm(messages):
        start = time.perf_counter()
        try:
            return lm(messages)
        finally:
            spent["model"] += time.perf_counter() - start
            spent["calls"] += 1

    def record(tool, text, ids, total):
        steps.append({"tool": tool, "input": text, "hits": total,
                      "gold": [i for i in ids if i in item["support"]]})

    def search(query: str, k: int = 5) -> list:
        start = time.perf_counter()
        hits = [archive[i] for i, _ in adapters.run_bm25_search(index, query, k)]
        spent["search"] += time.perf_counter() - start
        record("bm25", query, [e["id"] for e in hits], len(hits))
        return hits

    start = time.perf_counter()
    if setup == "rg_agentic":
        result = rg_search.answer_with_rg(item["question"], timed_lm, on_step=record)
    else:
        budget = email_qa.HOP_BUDGET
        email_qa.HOP_BUDGET = 1 if setup == "bm25_oneshot" else budget
        try:
            result = adapters.run_email_qa(item["question"], search, timed_lm)
        finally:
            email_qa.HOP_BUDGET = budget
    total = time.perf_counter() - start
    if setup == "rg_agentic":  # everything that was not the model is rg
        spent["search"] = total - spent["model"]

    answer = result.get("answer")
    correct = answer is not None and contains_any(answer, item["answers"])
    supported = bool(set(item["support"]) & set(result.get("support") or []))
    if correct and supported:
        stage = "ok"
    elif any(s["gold"] for s in steps):
        stage = "wrong_answer"
    else:
        stage = "not_found"
    return {
        "stage": stage,
        "gold_rank": None,
        "total_s": total,
        "search_s": spent["search"],
        "model_s": spent["model"],
        "model_calls": spent["calls"],
        "cost_usd": getattr(lm, "cost_usd", 0.0) - cost_before,
        "answer": answer,
        "steps": steps,
    }


def save(report: dict, path: Path = OUTPUT) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, indent=1), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--llm", action="store_true", help="also run the paid setups")
    parser.add_argument("--n", type=int, default=25, help="first N questions")
    parser.add_argument("--runs", type=int, default=3, help="repeats of each paid setup")
    args = parser.parse_args()

    items = load_fixture("email_qa.json")[: args.n]
    archive = data.load_emails()
    index = adapters.run_bm25_build([data.email_text(e) for e in archive])
    setups = [s for s, info in SETUPS.items() if args.llm or not info["paid"]]
    report = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "top_k": TOP_K,
        "setups": [{"id": s, **SETUPS[s]} for s in setups],
        "questions": items,
        "rows": [],
    }
    lm = None
    if args.llm:
        # cache=False: a cached reply returns at once and would fake the timing.
        lm = LM(tag="dev/bench_search", cache=False)
        paid = sum(SETUPS[s]["paid"] for s in setups)
        print(f"Paid run: {paid} setups x {len(items)} questions x {args.runs} runs on {lm.model}")

    for setup in setups:
        runs = args.runs if SETUPS[setup]["paid"] else 1
        for run in range(1, runs + 1):
            for item in items:
                if SETUPS[setup]["paid"]:
                    row = answer_row(setup, item, archive, index, lm)
                else:
                    row = retrieval_row(setup, item, archive, index)
                report["rows"].append({"setup": setup, "qid": item["id"], "run": run, **row})
                if SETUPS[setup]["paid"]:
                    save(report)  # keep what was paid for if a later call fails
        rows = [r for r in report["rows"] if r["setup"] == setup]
        good = sum(r["stage"] in ("ok", "found") for r in rows)
        median = statistics.median(r["total_s"] for r in rows)
        what = "answered right" if SETUPS[setup]["paid"] else f"gold in top {TOP_K}"
        print(f"{SETUPS[setup]['label']:15} {what}: {good}/{len(rows)}   median {median * 1000:.0f} ms"
              f"   ${sum(r['cost_usd'] for r in rows):.4f}")
    save(report)
    print(f"Saved {OUTPUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
