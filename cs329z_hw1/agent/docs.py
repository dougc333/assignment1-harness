from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from cs329z_hw1.pipelines.bm25 import BM25Index, build_bm25, search_bm25
from cs329z_hw1.tokenizer import tokenize
from cs329z_hw1.tokens import count_tokens
from cs329z_hw1.types import DocWindow, SearchResult

SNIPPET_MAX_TOKENS = 150
WINDOW_TARGET_TOKENS = 800   # well under the 1,500-token hard cap
WINDOW_HARD_MAX_TOKENS = 1500
CHUNK_TARGET_TOKENS = 120


@dataclass
class _Chunk:
    doc_id: str
    title: str
    start_line: int  # 1-based
    text: str


@dataclass
class DocIndex:
    docs_by_id: dict[str, dict[str, Any]]
    chunks: list[_Chunk]
    bm25: BM25Index


def _make_chunks(doc: dict) -> list[_Chunk]:
    lines = doc["text"].splitlines()
    if not lines:
        return [_Chunk(doc["doc_id"], doc["title"], 1, "")]

    chunks: list[_Chunk] = []
    i = 0
    n = len(lines)
    while i < n:
        start = i
        buf: list[str] = [lines[i]]
        i += 1
        while i < n and count_tokens("\n".join(buf + [lines[i]])) <= CHUNK_TARGET_TOKENS:
            buf.append(lines[i])
            i += 1
        chunks.append(_Chunk(doc["doc_id"], doc["title"], start + 1, "\n".join(buf)))
    return chunks


def _extract_snippet(doc_text: str, chunk: _Chunk, query_terms: set[str]) -> str:
    """Return a verbatim snippet (<= 150 tokens) from the document containing a matched term."""
    text = chunk.text
    # If the chunk is too short (< 4 tokens), expand using surrounding text from doc_text
    if len(tokenize(text)) < 4:
        pos = doc_text.find(text) if text else 0
        pos = max(pos, 0)
        text = doc_text[pos : pos + 560]

    # Center around the first matching query term inside `text`
    match_pos = -1
    if query_terms:
        for m in re.finditer(r"[a-z0-9]+", text.lower()):
            if m.group(0) in query_terms:
                match_pos = m.start()
                break

    max_chars = SNIPPET_MAX_TOKENS * 4 - 8  # ~592 chars -> safely <= 150 tokens
    if len(text) <= max_chars:
        snippet = text.strip()
    else:
        if match_pos == -1:
            start = 0
        else:
            start = max(0, match_pos - max_chars // 3)
            # Snap start forward to a whitespace boundary if we started mid-word
            if start > 0 and text[start - 1].isalnum():
                space = text.find(" ", start)
                if space != -1 and space < match_pos:
                    start = space + 1
        end = min(len(text), start + max_chars)
        if end < len(text) and text[end].isalnum():
            space = text.rfind(" ", start, end)
            if space > start:
                end = space
        snippet = text[start:end].strip()

    # Safety trim to guarantee count_tokens(snippet) <= SNIPPET_MAX_TOKENS
    while count_tokens(snippet) > SNIPPET_MAX_TOKENS and " " in snippet:
        snippet = snippet.rsplit(" ", 1)[0].strip()
    if count_tokens(snippet) > SNIPPET_MAX_TOKENS:
        snippet = snippet[: SNIPPET_MAX_TOKENS * 4]

    return snippet or doc_text[:max_chars].strip()


def build_doc_index(docs: list[dict]) -> DocIndex:
    docs_by_id: dict[str, dict[str, Any]] = {}
    chunks: list[_Chunk] = []

    for doc in docs:
        lines = doc["text"].splitlines()
        docs_by_id[doc["doc_id"]] = {
            "doc_id": doc["doc_id"],
            "title": doc["title"],
            "text": doc["text"],
            "lines": lines,
        }
        chunks.extend(_make_chunks(doc))

    bm25 = build_bm25([f"{c.title}\n{c.text}" for c in chunks])
    return DocIndex(docs_by_id=docs_by_id, chunks=chunks, bm25=bm25)


def search_docs(index: DocIndex, query: str, k: int = 5) -> list[SearchResult]:
    if k <= 0:
        return []
    query_terms = set(tokenize(query))
    if not query_terms:
        return []

    # Retrieve more chunks than k so we can keep the best chunk per document
    raw_hits = search_bm25(index.bm25, query, max(k * 5, 25))
    if not raw_hits:
        return []

    results: list[SearchResult] = []
    seen_docs: set[str] = set()
    for chunk_id, _score in raw_hits:
        chunk = index.chunks[chunk_id]
        if chunk.doc_id in seen_docs:
            continue
        seen_docs.add(chunk.doc_id)
        doc = index.docs_by_id[chunk.doc_id]
        snippet = _extract_snippet(doc["text"], chunk, query_terms)
        results.append(
            {
                "doc_id": chunk.doc_id,
                "title": chunk.title,
                "snippet": snippet,
                "start_line": chunk.start_line,  # extra key allowed by tests; helps read_doc!
            }
        )
        if len(results) >= k:
            break

    return results


def read_doc(index: DocIndex, doc_id: str, start_line: int = 1) -> DocWindow:
    if doc_id not in index.docs_by_id:
        raise KeyError(f"Unknown doc_id: {doc_id!r}")

    doc = index.docs_by_id[doc_id]
    lines = doc["lines"]
    total_lines = len(lines)

    if not isinstance(start_line, int) or start_line < 1 or start_line > total_lines:
        raise ValueError(
            f"start_line {start_line} out of range for {doc_id!r} (1..{total_lines})"
        )

    # Always include at least start_line, then expand while within WINDOW_TARGET_TOKENS
    end_line = start_line
    chosen = [lines[start_line - 1]]
    while end_line < total_lines:
        candidate = "\n".join(chosen + [lines[end_line]])
        if count_tokens(candidate) > WINDOW_TARGET_TOKENS:
            break
        chosen.append(lines[end_line])
        end_line += 1

    text = "\n".join(chosen)
    # Guarantee hard cap even if a single line were somehow huge
    if count_tokens(text) > WINDOW_HARD_MAX_TOKENS:
        text = text[: WINDOW_HARD_MAX_TOKENS * 4]

    return {
        "doc_id": doc_id,
        "start_line": start_line,
        "end_line": end_line,
        "total_lines": total_lines,
        "text": text,
    }