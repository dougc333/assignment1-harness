from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from cs329z_hw1.llm import OutputTruncated
from cs329z_hw1.pipelines.priority import classify_priority
from cs329z_hw1.types import Email, LMCallable

DIGEST_SYSTEM_PROMPT = """You write a concise morning email digest for a busy employee.
Rules:
1. Keep the entire digest under 250 words (hard limit: 300 words).
2. Put URGENT items first in their own section.
3. For EVERY urgent item, you MUST include the exact name of every company, project, site, or key entity mentioned in that email — never replace proper names with generic descriptions.
4. After urgent items, briefly summarize key NORMAL items in a few short bullets.
5. Only mention emails provided below; do not invent details.
"""


def _format_item(email: Email, reason: str, body_limit: int) -> str:
    subject = (email.get("subject") or "(no subject)").strip()
    sender = email.get("from", "")
    body = " ".join((email.get("body") or "").split())[:body_limit]
    return f"- From: {sender} | Subject: {subject} | Reason: {reason} | Excerpt: {body}"


def build_daily_digest(emails: list[Email], lm: LMCallable) -> str:
    if not emails:
        return "No emails for this day."

    # 1. Classify concurrently (read-only, never mutates `emails`)
    with ThreadPoolExecutor(max_workers=8) as pool:
        labels = list(pool.map(lambda e: classify_priority(e, lm), emails))

    # 2. Drop "ignore", treat "unknown" as "normal", keep one item per thread
    threads: dict[str, tuple[str, Email, str]] = {}
    for email, info in zip(emails, labels):
        cat = info["category"]
        if cat == "ignore":
            continue
        if cat == "unknown":
            cat = "normal"

        tid = email.get("thread_id") or email.get("id") or ""
        reason = info["reason"]

        if tid not in threads:
            threads[tid] = (cat, email, reason)
        else:
            prev_cat, _, _ = threads[tid]
            # Upgrade to urgent if a later email in the thread is urgent
            if cat == "urgent" and prev_cat != "urgent":
                threads[tid] = (cat, email, reason)

    urgent = [(e, r) for cat, e, r in threads.values() if cat == "urgent"]
    normal = [(e, r) for cat, e, r in threads.values() if cat == "normal"]

    if not urgent and not normal:
        return "No urgent or normal emails for this day."

    # 3. Build prompt for the final writer call
    sections = []
    if urgent:
        lines = [_format_item(e, r, body_limit=400) for e, r in urgent]
        sections.append("URGENT EMAILS:\n" + "\n".join(lines))
    if normal:
        lines = [_format_item(e, r, body_limit=150) for e, r in normal[:25]]
        sections.append("NORMAL EMAILS:\n" + "\n".join(lines))

    messages = [
        {"role": "system", "content": DIGEST_SYSTEM_PROMPT},
        {"role": "user", "content": "\n\n".join(sections)},
    ]
    try:
        reply = lm(messages)
    except OutputTruncated as exc:
        reply = exc.text

    return (reply or "").strip()