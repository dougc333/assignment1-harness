from __future__ import annotations

import threading
from typing import Any

from cs329z_hw1 import data
from cs329z_hw1.cardinal import cardinal_spec
from cs329z_hw1.pipelines.bm25 import build_bm25, search_bm25
from cs329z_hw1.pipelines.daily_digest import build_daily_digest
from cs329z_hw1.agent.docs import build_doc_index, read_doc as read_window, search_docs as search_index
from cs329z_hw1.pipelines.email_qa import answer_email_qa
from cs329z_hw1.types import AgentConfig, LMCallable, ToolSpec
from cs329z_hw1.agent.terminal import make_terminal_tool
from cs329z_hw1.agent.memory import make_memory_tools

# Lazy, thread-safe cache for the email archive + BM25 index
_EMAIL_LOCK = threading.Lock()
_EMAIL_CACHE: dict[str, Any] = {}


def _get_email_store() -> tuple[list[dict], dict[str, dict], Any]:
    """Load emails and build the BM25 index on first use only."""
    with _EMAIL_LOCK:
        if "index" not in _EMAIL_CACHE:
            emails = data.load_emails()
            by_id = {e["id"]: e for e in emails}
            index = build_bm25([data.email_text(e) for e in emails])
            _EMAIL_CACHE["emails"] = emails
            _EMAIL_CACHE["by_id"] = by_id
            _EMAIL_CACHE["index"] = index
        return _EMAIL_CACHE["emails"], _EMAIL_CACHE["by_id"], _EMAIL_CACHE["index"]


# Same idea for the company documents: build the index once, on first use.
_DOC_LOCK = threading.Lock()
_DOC_CACHE: dict[str, Any] = {}
MAX_DOC_RESULTS = 8  # snippets are up to 150 tokens each


def _get_doc_index() -> Any:
    with _DOC_LOCK:
        if "index" not in _DOC_CACHE:
            _DOC_CACHE["index"] = build_doc_index(data.load_docs())
        return _DOC_CACHE["index"]


def make_ask_user_tool(config: AgentConfig) -> ToolSpec:
    def ask_user(question: str) -> str:
        if config.user is None:
            return "No user is available to answer questions."
        return str(config.user.ask(question))

    return cardinal_spec(
        "ask_user",
        "Ask the user a clarifying question when their request is ambiguous or missing details.",
        ask_user,
    )


# def make_memory_tools(config: AgentConfig) -> list[ToolSpec]:
#     # Placeholders until Problem 12 (memory)
#     def remember(fact: str) -> str:
#         return f"Remembered: {fact}"

#     def recall(query: str) -> str:
#         return "No saved memories yet."

#     return [
#         cardinal_spec(
#             "remember",
#             "Save an important user preference or fact to persistent memory for future sessions.",
#             remember,
#         ),
#         cardinal_spec(
#             "recall",
#             "Search persistent memory for facts saved in earlier sessions.",
#             recall,
#         ),
#     ]


def build_cardinal_tools(lm: LMCallable, config: AgentConfig) -> list[ToolSpec]:
    aux_lm = config.aux_lm if config.aux_lm is not None else lm

    def search_emails(query: str, k: int = 5) -> str:
        emails, _, index = _get_email_store()
        hits = search_bm25(index, query, k)
        if not hits:
            return "No matching emails found."
        lines = []
        for doc_id, score in hits:
            e = emails[doc_id]
            snippet = " ".join((e.get("body") or "").split())[:200]
            lines.append(
                f"{e['id']} | {e['date']} | From: {e['from']} | Subject: {e['subject']} | {snippet}"
            )
        return "\n".join(lines)

    def read_email(email_id: str) -> str:
        _, by_id, _ = _get_email_store()
        if email_id not in by_id:
            raise KeyError(f"Unknown email_id: {email_id}")
        e = by_id[email_id]
        to_str = ", ".join(e.get("to") or [])
        return (
            f"ID: {e['id']}\nDate: {e['date']}\nFrom: {e['from']}\n"
            f"To: {to_str}\nSubject: {e['subject']}\n\n{e['body']}"
        )

    def email_qa(question: str) -> str:
        emails, _, index = _get_email_store()

        def _search(q: str, k: int = 5):
            return [emails[doc_id] for doc_id, _ in search_bm25(index, q, k)]

        res = answer_email_qa(question, _search, aux_lm)
        return f"Answer: {res['answer']}\nSupport: {', '.join(res['support'])}"

    def daily_digest(date: str) -> str:
        day_emails = data.emails_on(date)
        return build_daily_digest(day_emails, aux_lm)

    def search_docs(query: str, k: int = 5) -> str:
        hits = search_index(_get_doc_index(), query, min(k, MAX_DOC_RESULTS))
        if not hits:
            return "No matching documents found."
        return "\n\n".join(
            f"{h['doc_id']} | {h['title']} | from line {h['start_line']}\n{h['snippet']}" for h in hits
        )

    def read_doc(doc_id: str, start_line: int = 1) -> str:
        window = read_window(_get_doc_index(), doc_id, start_line)
        header = f"{doc_id}: lines {window['start_line']}-{window['end_line']} of {window['total_lines']}"
        if window["end_line"] < window["total_lines"]:
            header += f" (continue from start_line={window['end_line'] + 1})"
        return f"{header}\n{window['text']}"

    return [
        cardinal_spec(
            "search_emails",
            "Search the 2001 email archive with BM25 keywords and return matching email IDs and snippets.",
            search_emails,
        ),
        cardinal_spec(
            "read_email",
            "Read the full contents of one email from the 2001 archive by its email_id.",
            read_email,
        ),
        cardinal_spec(
            "email_qa",
            "Answer a factual question over the 2001 email archive using multi-hop search.",
            email_qa,
        ),
        cardinal_spec(
            "daily_digest",
            "Generate a morning priority digest of all emails from one calendar date (YYYY-MM-DD).",
            daily_digest,
        ),
        cardinal_spec(
            "search_docs",
            "Search Cardinal Energy company documents and return doc IDs, titles, and snippets.",
            search_docs,
        ),
        cardinal_spec(
            "read_doc",
            "Read a window of lines from one Cardinal Energy document by doc_id and start_line.",
            read_doc,
        ),
        make_terminal_tool(config),
        *make_memory_tools(config),
        make_ask_user_tool(config),
    ]


def resolve_tools(
    lm: LMCallable,
    tools: list[ToolSpec] | None,
    config: AgentConfig,
) -> list[ToolSpec]:
    if tools is None:
        return build_cardinal_tools(lm, config)

    resolved = list(tools)
    names = {t.name for t in resolved}

    if config.memory_dir is not None:
        for spec in make_memory_tools(config):
            if spec.name not in names:
                resolved.append(spec)
                names.add(spec.name)

    if config.user is not None and "ask_user" not in names:
        resolved.append(make_ask_user_tool(config))

    return resolved