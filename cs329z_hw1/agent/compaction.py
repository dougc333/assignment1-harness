from __future__ import annotations

from cs329z_hw1.llm import OutputTruncated
from cs329z_hw1.tokens import count_message_tokens, count_tokens
from cs329z_hw1.types import LMCallable

SUMMARY_PREFIX = "[Conversation summary of earlier turns]"

SUMMARY_SYSTEM_PROMPT = """Summarize the earlier conversation turns below into a concise memory block (under 250 words).
CRITICAL: You MUST preserve verbatim any user constraints, rules, preferences, budgets, dollar amounts, cities/locations, dates, IDs, names, and key decisions — including any already listed in an earlier summary.
Omit verbose raw tool outputs and routine filler."""


def clip_tool_result(content: str, context_budget: int) -> str:
    """Clip a single huge tool result so it cannot blow the entire context_budget."""
    max_tokens = max(200, context_budget // 3)
    if count_tokens(content) <= max_tokens:
        return content
    max_chars = max_tokens * 4
    half = max(60, (max_chars - 60) // 2)
    omitted = len(content) - 2 * half
    return f"{content[:half]}\n... [{omitted} chars truncated to fit context_budget] ...\n{content[-half:]}"


def _summarize_with_aux(older: list[dict], aux_lm: LMCallable, max_tokens: int) -> str:
    lines = []
    for m in older:
        role = m.get("role", "user")
        text = (m.get("content") or "").strip()
        if len(text) > 1200:
            text = text[:1200] + " ...[truncated]"
        lines.append(f"{role.upper()}: {text}")
    transcript_blob = "\n".join(lines)
    # Keep the aux_lm prompt itself reasonably bounded
    if len(transcript_blob) > 24_000:
        transcript_blob = transcript_blob[:12_000] + "\n...[middle omitted]...\n" + transcript_blob[-12_000:]

    try:
        summary = aux_lm([
            {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
            {"role": "user", "content": transcript_blob},
        ])
    except OutputTruncated as exc:
        summary = exc.text
    except Exception:
        summary = ""

    summary = (summary or "").strip() or "Earlier turns summarized."
    # Cap summary size (important when canned_aux returns a fixed string)
    max_chars = max(120, max_tokens * 4)
    if len(summary) > max_chars:
        summary = summary[:max_chars].rstrip() + "..."
    return summary


def compact_messages(
    messages: list[dict],
    context_budget: int,
    aux_lm: LMCallable,
    current_user_msg: str,
) -> list[dict]:
    """Return a list of messages with count_message_tokens(result) <= context_budget.
    Always keeps messages[0] (system prompt) and the current user message.
    Does not mutate older transcripts."""
    if count_message_tokens(messages) <= context_budget:
        return messages

    # Work on shallow copies of dicts so we don't corrupt anything recorded earlier
    msgs = [dict(m) for m in messages]
    system_msg = msgs[0]

    # Locate the current user message (search from the end)
    cur_idx = len(msgs) - 1
    for i in range(len(msgs) - 1, 0, -1):
        if msgs[i].get("role") == "user" and msgs[i].get("content") == current_user_msg:
            cur_idx = i
            break

    # Tier 1: Cheap pass — shrink older tool outputs (strictly before the last 2 messages, never cur_idx)
    protect_from = max(cur_idx, len(msgs) - 2)
    for i in range(1, protect_from):
        if i == cur_idx:
            continue
        content = msgs[i].get("content", "")
        if msgs[i].get("role") == "user" and content.startswith("Tool ") and len(content) > 120:
            first_line = content.splitlines()[0][:80]
            msgs[i]["content"] = f"{first_line} ... [earlier tool output compacted]"

    if count_message_tokens(msgs) <= context_budget:
        return msgs

    # Tier 2: Summarize everything before the current user message using aux_lm
    if cur_idx > 1:
        older = msgs[1:cur_idx]
        recent = msgs[cur_idx:]
        summary_cap = min(350, max(100, context_budget // 8))
        summary = _summarize_with_aux(older, aux_lm, max_tokens=summary_cap)
        summary_msg = {"role": "user", "content": f"{SUMMARY_PREFIX}\n{summary}"}
        msgs = [system_msg, summary_msg] + recent

    if count_message_tokens(msgs) <= context_budget:
        return msgs

    # Tier 3: Hard safety fallback — keep system, summary (if any), current user message, and latest turns
    has_summary = len(msgs) > 1 and msgs[1].get("content", "").startswith(SUMMARY_PREFIX)
    head = [system_msg, msgs[1]] if has_summary else [system_msg]
    cur_user_entry = {"role": "user", "content": current_user_msg}

    # Find messages strictly after the current user message
    after_cur_idx = next(
        (i for i in range(len(msgs) - 1, 0, -1) if msgs[i].get("role") == "user" and msgs[i].get("content") == current_user_msg),
        len(msgs) - 1,
    )
    tail = msgs[after_cur_idx + 1 :]

    # Keep as many trailing messages as fit alongside head + current user message
    kept_tail: list[dict] = []
    for m in reversed(tail):
        candidate = head + [cur_user_entry] + [m] + kept_tail
        if count_message_tokens(candidate) <= context_budget:
            kept_tail.insert(0, m)
        else:
            break

    result = head + [cur_user_entry] + kept_tail

    # If even head + current user message is over budget (e.g., summary too big), drop summary
    if count_message_tokens(result) > context_budget and has_summary:
        result = [system_msg, cur_user_entry] + kept_tail
        while count_message_tokens(result) > context_budget and kept_tail:
            kept_tail.pop(0)
            result = [system_msg, cur_user_entry] + kept_tail

    return result