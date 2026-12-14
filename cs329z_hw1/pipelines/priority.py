from __future__ import annotations

import json
import re

from cs329z_hw1.llm import OutputTruncated
from cs329z_hw1.types import Email, LMCallable

VALID_LABELS = ("urgent", "normal", "ignore")

SYSTEM_PROMPT = """You classify an email's priority for its recipient (the `to` field) at the time it was sent.
Return ONLY a JSON object with two keys:
{"category": "urgent" | "normal" | "ignore", "reason": "<one-sentence reason>"}

Rubric (working days are Monday–Friday, counted from the email's date):
- urgent: BOTH must be true:
  (1) It asks the recipient to do something, or reports a live problem the recipient is responsible for.
  (2) Action is needed the same day, the next working day, or by a stated deadline <= 2 working days away.
- normal: Legitimate work or personal mail written for this recipient or a small working group with no deadline within 2 working days (status updates, FYIs, questions, docs to review, later scheduling, replies, personal/social notes from people they know).
- ignore: Mail the recipient can leave unread at no cost (ads/spam, newsletters/digests, announcements to large employee lists, automated notices asking nothing of the recipient).

Tie-breakers:
- Wording alone does not decide the label ("URGENT" in subject asking nothing -> not urgent; mass mail saying "act now" -> ignore).
- A request with no deadline or a deadline > 2 working days away is normal.
- An automated notice asking THIS specific recipient to act is normal (or urgent if deadline <= 2 working days).
- A short personal/social message from someone the recipient knows is normal, not ignore.
"""


def _format_email(email: Email) -> str:
    to_list = ", ".join(email.get("to") or [])
    body = (email.get("body") or "")[:6000]
    return (
        f"From: {email.get('from', '')}\n"
        f"To: {to_list}\n"
        f"Date: {email.get('date', '')}\n"
        f"Subject: {email.get('subject', '')}\n\n"
        f"{body}"
    )


def _parse_reply(reply: str) -> dict:
    text = (reply or "").strip()
    if not text:
        return {"category": "unknown", "reason": "Model returned an empty reply."}

    # 1. Try JSON first (matches our prompt format + json_like test)
    json_match = re.search(r"\{.*\}", text, flags=re.DOTALL)
    if json_match:
        try:
            data = json.loads(json_match.group(0))
            if isinstance(data, dict):
                cat = str(data.get("category", "")).strip().lower()
                reason = str(data.get("reason", "")).strip()
                if cat in VALID_LABELS:
                    return {
                        "category": cat,
                        "reason": reason or f"Classified as {cat}.",
                    }
        except Exception:
            pass

    # 2. Fallback: look for a standalone label word (case-insensitive)
    matches = re.findall(r"\b(urgent|normal|ignore)\b", text, flags=re.IGNORECASE)
    if not matches:
        return {"category": "unknown", "reason": text[:200]}

    # Use the last match (handles "Let me think... Final: normal")
    cat = matches[-1].lower()
    return {"category": cat, "reason": text[:200]}


def classify_priority(email: Email, lm: LMCallable) -> dict:
    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": _format_email(email)},
    ]
    try:
        reply = lm(messages)
    except OutputTruncated as exc:
        reply = exc.text
    return _parse_reply(reply)