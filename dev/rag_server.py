"""HTTP server for the Multihop RAG Search UI.

Run from /Users/dc/assignment1-harness:
    uv run python dev/rag_server.py --port 8766

Serves:
- /api/info      corpus stats, defaults, benchmark questions from email_qa.json
- /api/search    instant offline BM25 single-hop search (search terms + IDF + Top-K breakdown)
- /api/run-qa    full LLM-driven multihop RAG trace (every hop, query, terms, Top-K, LLM decision, answer)
- /api/email/:id fetch full email by ID
- Static React UI from dev/rag_ui/dist/

Standard library only (no extra Python dependencies).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import re
import sqlite3
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
load_dotenv(REPO_ROOT / ".env", override=False)

from cs329z_hw1 import adapters, data  # noqa: E402
from cs329z_hw1.llm import LM  # noqa: E402
from cs329z_hw1.pipelines.bm25 import B, K1  # noqa: E402
from cs329z_hw1.pipelines.email_qa import DEFAULT_K, HOP_BUDGET, _parse_json  # noqa: E402
from cs329z_hw1.tokenizer import tokenize  # noqa: E402
from tests.helpers import contains_any, load_fixture  # noqa: E402

UI_DIST_DIR = Path(__file__).resolve().parent / "rag_ui" / "dist"
HISTORY_DB_PATH = REPO_ROOT / "runs" / "rag_history.db"


class HistoryDB:
    """SQLite persistence for multi-hop RAG query results (survives refresh & server restarts)."""

    def __init__(self, db_path: Path = HISTORY_DB_PATH) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS qa_runs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    cache_key TEXT UNIQUE NOT NULL,
                    question_id TEXT,
                    question TEXT NOT NULL,
                    k INTEGER NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    stage TEXT,
                    hops_count INTEGER NOT NULL,
                    answer TEXT,
                    cost_usd REAL NOT NULL DEFAULT 0.0,
                    seconds REAL NOT NULL DEFAULT 0.0,
                    created_at REAL NOT NULL,
                    result_json TEXT NOT NULL
                )
                """
            )
            self._conn.commit()

    @staticmethod
    def make_key(question: str, k: int, provider: str, model: str, hop1_pick: int | None = None) -> str:
        norm = re.sub(r"\s+", " ", question.strip().lower())
        blob = json.dumps([norm, int(k), provider, model, hop1_pick], ensure_ascii=False)
        return hashlib.sha256(blob.encode("utf-8")).hexdigest()

    def get_by_key(self, cache_key: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, created_at, result_json FROM qa_runs WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
        if not row:
            return None
        data = json.loads(row["result_json"])
        data["history_id"] = row["id"]
        data["cached_from_db"] = True
        data["saved_at"] = row["created_at"]
        return data

    def get_by_id(self, run_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, created_at, result_json FROM qa_runs WHERE id = ?",
                (run_id,),
            ).fetchone()
        if not row:
            return None
        data = json.loads(row["result_json"])
        data["history_id"] = row["id"]
        data["cached_from_db"] = True
        data["saved_at"] = row["created_at"]
        return data

    def save(self, cache_key: str, result: dict[str, Any], question_id: str | None) -> int:
        now = time.time()
        stage = (result.get("eval") or {}).get("stage")
        cost = float((result.get("usage") or {}).get("cost_usd") or 0.0)
        payload = json.dumps(result, ensure_ascii=False, default=str)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO qa_runs
                    (cache_key, question_id, question, k, provider, model, stage, hops_count, answer, cost_usd, seconds, created_at, result_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    question_id=excluded.question_id,
                    stage=excluded.stage,
                    hops_count=excluded.hops_count,
                    answer=excluded.answer,
                    cost_usd=excluded.cost_usd,
                    seconds=excluded.seconds,
                    created_at=excluded.created_at,
                    result_json=excluded.result_json
                """,
                (
                    cache_key,
                    question_id,
                    result["question"],
                    int(result["k"]),
                    str(result.get("provider") or ""),
                    str(result.get("model") or ""),
                    stage,
                    len(result.get("hops") or []),
                    result.get("answer"),
                    cost,
                    float(result.get("seconds") or 0.0),
                    now,
                    payload,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT id FROM qa_runs WHERE cache_key = ?", (cache_key,)
            ).fetchone()
            return int(row["id"])

    def list_runs(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, question_id, question, k, provider, model, stage,
                       hops_count, answer, cost_usd, seconds, created_at
                FROM qa_runs
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def delete(self, run_id: int) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM qa_runs WHERE id = ?", (run_id,))
            self._conn.commit()
            return cur.rowcount > 0


class DirectOpenAILM:
    """Lightweight OpenAI-compatible LM wrapper (DeepSeek, Nous, Ollama, etc.)."""

    def __init__(self, *, api_key: str, base_url: str, model: str, max_tokens: int = 1200) -> None:
        from openai import OpenAI

        self.model = model
        self.base_url = base_url
        self.max_tokens = max_tokens
        self._client = OpenAI(api_key=api_key, base_url=base_url, timeout=120, max_retries=3)
        self.calls = 0
        self.cached_calls = 0
        self.cost_usd = 0.0

    def __call__(self, messages: list[dict[str, Any]]) -> str:
        resp = self._client.chat.completions.create(
            model=self.model,
            messages=messages,
            max_tokens=self.max_tokens,
            temperature=0.0,
        )
        self.calls += 1
        usage = getattr(resp, "usage", None)
        if usage is not None:
            prompt_toks = getattr(usage, "prompt_tokens", 0) or 0
            comp_toks = getattr(usage, "completion_tokens", 0) or 0
            # DeepSeek-V3 approximate pricing ($0.27/1M in, $1.10/1M out)
            self.cost_usd += (prompt_toks * 0.27 + comp_toks * 1.10) / 1_000_000.0
        return (resp.choices[0].message.content or "").strip()

    def usage(self) -> dict[str, Any]:
        return {
            "calls": self.calls,
            "cached_calls": self.cached_calls,
            "cost_usd": round(self.cost_usd, 6),
        }


def resolve_lm(model_override: str | None = None):
    """Pick DeepSeek (if DEEPSEEK_API_KEY set), Nous, custom OpenAI-compatible, or course OpenRouter LM."""
    if os.environ.get("RAG_BASE_URL") and os.environ.get("RAG_API_KEY"):
        model = model_override or os.environ.get("RAG_MODEL", "deepseek-chat")
        return DirectOpenAILM(
            api_key=os.environ["RAG_API_KEY"],
            base_url=os.environ["RAG_BASE_URL"],
            model=model,
        ), "custom"
    if os.environ.get("DEEPSEEK_API_KEY"):
        model = model_override or os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")
        return DirectOpenAILM(
            api_key=os.environ["DEEPSEEK_API_KEY"],
            base_url=os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
            model=model,
        ), "deepseek"
    if os.environ.get("NOUS_API_KEY"):
        model = model_override or os.environ.get("NOUS_MODEL", "Hermes-4-70B")
        return DirectOpenAILM(
            api_key=os.environ["NOUS_API_KEY"],
            base_url=os.environ.get("NOUS_BASE_URL", "https://inference-api.nousresearch.com/v1"),
            model=model,
        ), "nous"
    return LM(model_override or None, tag="dev/rag_ui"), "openrouter"


def analyze_terms(index, query: str) -> list[dict[str, Any]]:
    """Return distinct tokenized search terms with IDF and document frequency."""
    seen: list[str] = []
    for tok in tokenize(query):
        if tok not in seen:
            seen.append(tok)
    out = []
    for term in seen:
        plist = index.postings.get(term)
        df = len(plist) if plist else 0
        idf = round(float(index.idf.get(term, 0.0)), 4)
        out.append({"term": term, "df": df, "idf": idf, "in_corpus": df > 0})
    return out


def term_contributions(index, doc_idx: int, terms: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Compute exact per-term BM25 score contribution for a single document."""
    contribs = []
    k1_plus_1 = K1 + 1.0
    dn = index.doc_norm[doc_idx]
    for t in terms:
        if not t["in_corpus"]:
            continue
        term = t["term"]
        plist = index.postings.get(term, [])
        # Look up doc_idx in postings
        tf = 0
        for did, freq in plist:
            if did == doc_idx:
                tf = freq
                break
        if tf > 0:
            score = index.idf[term] * (tf * k1_plus_1) / (tf + dn)
            contribs.append(
                {
                    "term": term,
                    "tf": tf,
                    "idf": t["idf"],
                    "score": round(float(score), 4),
                }
            )
    contribs.sort(key=lambda x: -x["score"])
    return contribs


class RagState:
    def __init__(self) -> None:
        t0 = time.time()
        self.archive = data.load_emails()
        self.by_id = {e["id"]: e for e in self.archive}
        self.texts = [data.email_text(e) for e in self.archive]
        self.index = adapters.run_bm25_build(self.texts)
        self.build_seconds = round(time.time() - t0, 3)
        try:
            self.questions = load_fixture("email_qa.json")
        except Exception:
            self.questions = []
        self.questions_by_id = {q["id"]: q for q in self.questions}
        self.db = HistoryDB()

    def bm25_hop(
        self,
        query: str,
        k: int = DEFAULT_K,
        seen_ids: set[str] | None = None,
        gold_ids: set[str] | None = None,
        pick_rank: int | None = None,
    ) -> dict[str, Any]:
        k = max(1, min(int(k or DEFAULT_K), 50))
        fetch_k = max(k, int(pick_rank)) if pick_rank else k
        seen_ids = seen_ids or set()
        gold_ids = gold_ids or set()
        t0 = time.time()
        terms = analyze_terms(self.index, query)
        raw_hits = adapters.run_bm25_search(self.index, query, fetch_k)
        ms = round((time.time() - t0) * 1000, 2)

        hits = []
        new_count = 0
        for rank, (doc_idx, score) in enumerate(raw_hits, start=1):
            if pick_rank is not None and rank != pick_rank:
                continue
            email = self.archive[doc_idx]
            eid = email["id"]
            is_new = eid not in seen_ids
            if is_new:
                new_count += 1
            hits.append(
                {
                    "rank": rank,
                    "doc_idx": doc_idx,
                    "id": eid,
                    "score": round(float(score), 4),
                    "is_new": is_new,
                    "is_gold": eid in gold_ids,
                    "matched_terms": term_contributions(self.index, doc_idx, terms),
                    "date": email.get("date", ""),
                    "from": email.get("from", ""),
                    "to": email.get("to") or [],
                    "subject": (email.get("subject") or "(no subject)").strip(),
                    "body": (email.get("body") or "").strip(),
                }
            )

        return {
            "query": query,
            "k": k,
            "pick_rank": pick_rank,
            "ms": ms,
            "terms": terms,
            "hits": hits,
            "new_count": new_count,
            "gold_hits": [h["id"] for h in hits if h["is_gold"]],
        }

    def run_multihop_qa(
        self,
        question: str,
        k: int = DEFAULT_K,
        model: str | None = None,
        question_id: str | None = None,
        force: bool = False,
        hop1_pick: int | None = None,
    ) -> dict[str, Any]:
        k = max(1, min(int(k or DEFAULT_K), 30))
        hop1_pick = int(hop1_pick) if hop1_pick else None
        fixture = self.questions_by_id.get(question_id) if question_id else None
        gold_ids = set(fixture["support"]) if fixture else set()

        lm, provider = resolve_lm(model)
        active_model = getattr(lm, "model", model or "default")
        cache_key = self.db.make_key(question, k, provider, active_model, hop1_pick=hop1_pick)

        if not force:
            cached = self.db.get_by_key(cache_key)
            if cached is not None and not cached.get("error"):
                return cached

        hops: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        prompts: list[str] = []

        def tracked_search(query: str, req_k: int = DEFAULT_K) -> list[dict[str, Any]]:
            effective_k = k if k else req_k
            is_hop1 = len(hops) == 0
            hop_data = self.bm25_hop(
                query,
                effective_k,
                seen_ids=seen_ids,
                gold_ids=gold_ids,
                pick_rank=hop1_pick if is_hop1 else None,
            )
            for h in hop_data["hits"]:
                seen_ids.add(h["id"])
            hop_data["hop"] = len(hops) + 1
            hop_data["seen_total"] = len(seen_ids)
            hops.append(hop_data)
            return [self.by_id[h["id"]] for h in hop_data["hits"]]

        def tracked_lm(messages):
            sys_prompt = next((m.get("content", "") for m in messages if m.get("role") == "system"), "")
            user_prompt = next((m.get("content", "") for m in reversed(messages) if m.get("role") == "user"), "")
            prompts.append(user_prompt)
            reply = lm(messages)
            parsed = _parse_json(reply)
            if hops:
                hops[-1]["llm_system_prompt"] = sys_prompt
                hops[-1]["llm_user_prompt"] = user_prompt
                hops[-1]["llm_reply"] = reply
                hops[-1]["llm_parsed"] = parsed
                hops[-1]["llm_action"] = str((parsed or {}).get("action", "")).lower() or None
                hops[-1]["next_query"] = (parsed or {}).get("query") if hops[-1]["llm_action"] == "search" else None
            return reply

        t0 = time.time()
        error = None
        result = {"answer": None, "support": []}
        try:
            result = adapters.run_email_qa(question, tracked_search, tracked_lm)
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
        seconds = round(time.time() - t0, 2)

        answer = result.get("answer")
        support = result.get("support") or []

        # Optional diagnostic stage when running a benchmark question
        eval_info = None
        if fixture:
            returned = {h["id"] for hop in hops for h in hop["hits"]}
            correct = answer is not None and contains_any(answer, fixture["answers"])
            supported = bool(gold_ids & set(support))
            found = sorted(gold_ids & returned)
            if error:
                stage = "error"
            elif correct and supported:
                stage = "ok"
            elif not found:
                stage = "not_found"
            else:
                last_prompt = prompts[-1] if prompts else ""
                in_emails = any(
                    contains_any(data.email_text(self.by_id[eid]), fixture["answers"])
                    for eid in found
                    if eid in self.by_id
                )
                in_prompt = any(f"[{eid}]" in last_prompt for eid in found) and (
                    not in_emails or contains_any(last_prompt, fixture["answers"])
                )
                stage = "answer" if in_prompt else "assembly"
            eval_info = {
                "question_id": fixture["id"],
                "expected_hops": fixture["hops"],
                "gold_answers": fixture["answers"],
                "gold_support": fixture["support"],
                "gold_returned": found,
                "correct": correct,
                "supported": supported,
                "stage": stage,
            }

        out = {
            "question": question,
            "k": k,
            "hop1_pick": hop1_pick,
            "hop_budget": HOP_BUDGET,
            "hops": hops,
            "answer": answer,
            "support": support,
            "support_emails": [self.by_id[eid] for eid in support if eid in self.by_id],
            "seconds": seconds,
            "provider": provider,
            "model": active_model,
            "usage": lm.usage(),
            "error": error,
            "eval": eval_info,
            "cached_from_db": False,
        }
        if not error:
            out["history_id"] = self.db.save(cache_key, out, question_id)
            out["saved_at"] = time.time()
        return out


def make_handler(state: RagState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            sys.stderr.write(f"[rag-ui] {self.address_string()} - {fmt % args}\n")

        def _cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def _send_json(self, payload: Any, status: int = 200) -> None:
            body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            path = unquote(urlparse(self.path).path)

            if path == "/api/info":
                provider = (
                    "custom"
                    if (os.environ.get("RAG_BASE_URL") and os.environ.get("RAG_API_KEY"))
                    else "deepseek"
                    if os.environ.get("DEEPSEEK_API_KEY")
                    else "nous"
                    if os.environ.get("NOUS_API_KEY")
                    else "openrouter"
                )
                active_model = (
                    os.environ.get("RAG_MODEL", "deepseek-chat")
                    if provider == "custom"
                    else os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")
                    if provider == "deepseek"
                    else os.environ.get("NOUS_MODEL", "Hermes-4-70B")
                    if provider == "nous"
                    else "openai/gpt-6-luna"
                )
                has_key = bool(
                    os.environ.get("RAG_API_KEY")
                    or os.environ.get("DEEPSEEK_API_KEY")
                    or os.environ.get("NOUS_API_KEY")
                    or os.environ.get("OPENROUTER_API_KEY")
                )
                self._send_json(
                    {
                        "n_docs": state.index.n_docs,
                        "avgdl": round(state.index.avgdl, 2),
                        "build_seconds": state.build_seconds,
                        "default_k": DEFAULT_K,
                        "hop_budget": HOP_BUDGET,
                        "has_api_key_hint": has_key,
                        "provider": provider,
                        "model": active_model,
                        "questions": state.questions,
                    }
                )
                return

            if path == "/api/history":
                self._send_json({"items": state.db.list_runs(), "db_path": str(state.db.db_path)})
                return

            m_hist = re.match(r"^/api/history/(\d+)$", path)
            if m_hist:
                item = state.db.get_by_id(int(m_hist.group(1)))
                if not item:
                    self._send_json({"error": "Saved run not found"}, status=404)
                    return
                self._send_json(item)
                return

            m_email = re.match(r"^/api/email/([^/]+)$", path)
            if m_email:
                eid = m_email.group(1)
                email = state.by_id.get(eid)
                if not email:
                    self._send_json({"error": "Email not found"}, status=404)
                    return
                self._send_json(email)
                return

            self._serve_static(path)

        def do_POST(self) -> None:
            path = unquote(urlparse(self.path).path)

            if path == "/api/search":
                try:
                    body = self._read_json()
                    query = str(body.get("query") or "").strip()
                    if not query:
                        self._send_json({"error": "Query cannot be empty"}, status=400)
                        return
                    k = int(body.get("k") or DEFAULT_K)
                    seen_ids = set(body.get("seen_ids") or [])
                    gold_ids = set(body.get("gold_ids") or [])
                    pick_rank = body.get("pick_rank")
                    pick_rank = int(pick_rank) if pick_rank else None
                    res = state.bm25_hop(query, k=k, seen_ids=seen_ids, gold_ids=gold_ids, pick_rank=pick_rank)
                    self._send_json(res)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=400)
                return

            if path == "/api/run-qa":
                try:
                    body = self._read_json()
                    question = str(body.get("question") or "").strip()
                    if not question:
                        self._send_json({"error": "Question cannot be empty"}, status=400)
                        return
                    k = int(body.get("k") or DEFAULT_K)
                    model = body.get("model") or None
                    question_id = body.get("question_id") or None
                    force = bool(body.get("force", False))
                    hop1_pick = body.get("hop1_pick")
                    hop1_pick = int(hop1_pick) if hop1_pick else None
                    res = state.run_multihop_qa(
                        question,
                        k=k,
                        model=model,
                        question_id=question_id,
                        force=force,
                        hop1_pick=hop1_pick,
                    )
                    self._send_json(res)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=500)
                return

            self._send_json({"error": "Not found"}, status=404)

        def do_DELETE(self) -> None:
            path = unquote(urlparse(self.path).path)
            m_hist = re.match(r"^/api/history/(\d+)$", path)
            if m_hist:
                deleted = state.db.delete(int(m_hist.group(1)))
                self._send_json({"deleted": deleted})
                return
            self._send_json({"error": "Not found"}, status=404)

        def _serve_static(self, path: str) -> None:
            if not UI_DIST_DIR.exists():
                msg = b"RAG UI not built yet. Run npm install && npm run build in dev/rag_ui."
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
                return

            rel = path.lstrip("/") or "index.html"
            target = (UI_DIST_DIR / rel).resolve()
            if not str(target).startswith(str(UI_DIST_DIR.resolve())) or not target.is_file():
                target = UI_DIST_DIR / "index.html"
            data_bytes = target.read_bytes()
            ctype, _ = mimetypes.guess_type(str(target))
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(data_bytes)))
            self.end_headers()
            self.wfile.write(data_bytes)

    return Handler


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Multihop RAG Search UI server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args(argv)

    os.chdir(REPO_ROOT)
    print("Building BM25 index over email archive…", flush=True)
    state = RagState()
    print(
        f"Indexed {state.index.n_docs:,} emails (avgdl={state.index.avgdl:.1f}) in {state.build_seconds}s",
        flush=True,
    )
    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    print(f"Multihop RAG UI listening on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
