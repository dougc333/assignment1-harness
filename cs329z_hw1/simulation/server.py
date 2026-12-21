"""HTTP + SSE server for the simulated-user evaluation UI.

Run from the repository root:
    uv run python -m cs329z_hw1.simulation.server --port 8765

Serves:
- REST API under /api/* to list personas, browse runs, launch live runs,
  stream turn-by-turn + judge events via SSE, inspect memory, and rescore.
- Built React UI from cs329z_hw1/simulation/ui/dist/ (if present).

Standard library only (no extra Python dependencies).
"""

from __future__ import annotations

import argparse
import dataclasses
import importlib
import json
import mimetypes
import os
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, unquote, urlparse

from cs329z_hw1.llm import BudgetExceeded
from cs329z_hw1.simulation.checks import run_checks
from cs329z_hw1.simulation.evaluate import (
    DEFAULT_CONCURRENCY,
    adapter_agent_factory,
    format_table,
    new_run_dir,
    points,
    required_successes,
)
from cs329z_hw1.simulation.judge import (
    MAX_ARGS_CHARS,
    MAX_RESULT_CHARS,
    MAX_TOOL_CALLS_SHOWN,
    evidence_terms,
    excerpts,
    judge_messages,
    judge_record,
)
from cs329z_hw1.simulation.persona import CATEGORIES, Persona, load_personas
from cs329z_hw1.simulation.persona_user import PersonaUser
from cs329z_hw1.simulation.record import (
    ConversationRecord,
    JudgeResult,
    SessionRecord,
    tool_calls,
)
from cs329z_hw1.simulation.runner import (
    _make_workspace,
    _usage,
    build_config,
    make_judge_lm,
    make_user_lm,
    score,
)

from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(REPO_ROOT / ".env", override=False)
DEFAULT_PERSONA_DIR = REPO_ROOT / "tests" / "fixtures" / "personas"
DEFAULT_RUNS_DIR = REPO_ROOT / "runs"
UI_DIST_DIR = Path(__file__).resolve().parent / "ui" / "dist"


class RunStopped(Exception):
    """Raised when the user requests stopping an active simulation run."""


class DirectOpenAILM:
    """OpenAI-compatible LM drop-in for local dev with DeepSeek / Nous."""

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        model: str,
        max_tokens: int = 2000,
        stop_event: Optional[threading.Event] = None,
        live_run: Optional["LiveRun"] = None,
    ) -> None:
        from openai import OpenAI

        self.model = model
        self.max_tokens = max_tokens
        self._stop_event = stop_event
        self._client = OpenAI(api_key=api_key, base_url=base_url, timeout=120, max_retries=3)
        if live_run is not None:
            live_run.register_client(self._client)
        self.calls = 0
        self.cached_calls = 0
        self.cost_usd = 0.0

    def __call__(self, messages: list[dict[str, Any]]) -> str:
        if self._stop_event is not None and self._stop_event.is_set():
            raise RunStopped()
        try:
            resp = self._client.chat.completions.create(
                model=self.model,
                messages=messages,
                max_tokens=self.max_tokens,
                temperature=0.0,
            )
        except Exception:
            if self._stop_event is not None and self._stop_event.is_set():
                raise RunStopped()
            raise
        if self._stop_event is not None and self._stop_event.is_set():
            raise RunStopped()
        self.calls += 1
        usage = getattr(resp, "usage", None)
        if usage is not None:
            in_tok = getattr(usage, "prompt_tokens", 0) or 0
            out_tok = getattr(usage, "completion_tokens", 0) or 0
            self.cost_usd += (in_tok * 0.27 + out_tok * 1.10) / 1_000_000.0
        return (resp.choices[0].message.content or "").strip()

    def usage(self) -> dict[str, Any]:
        return {
            "calls": self.calls,
            "cached_calls": self.cached_calls,
            "cost_usd": round(self.cost_usd, 6),
        }


def _direct_provider_config(model_override: Optional[str] = None) -> Optional[tuple[str, str, str]]:
    """Return (api_key, base_url, model) when using DeepSeek/Nous directly instead of OpenRouter."""
    if os.environ.get("SIM_PROVIDER", "").lower() == "openrouter":
        return None
    if os.environ.get("DEEPSEEK_API_KEY"):
        return (
            os.environ["DEEPSEEK_API_KEY"],
            os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
            model_override or os.environ.get("DEEPSEEK_MODEL", "deepseek-chat"),
        )
    if os.environ.get("NOUS_API_KEY"):
        return (
            os.environ["NOUS_API_KEY"],
            os.environ.get("NOUS_BASE_URL", "https://inference-api.nousresearch.com/v1"),
            model_override or os.environ.get("NOUS_MODEL", "Hermes-4-70B"),
        )
    return None


def _make_direct_agent_factory(
    adapters,
    api_key: str,
    base_url: str,
    model: str,
    live_run: Optional["LiveRun"] = None,
):
    stop_event = live_run.stop_event if live_run is not None else None

    def factory(persona: Persona):
        lm = DirectOpenAILM(
            api_key=api_key,
            base_url=base_url,
            model=model,
            max_tokens=2000,
            stop_event=stop_event,
            live_run=live_run,
        )
        aux = DirectOpenAILM(
            api_key=api_key,
            base_url=base_url,
            model=model,
            max_tokens=1500,
            stop_event=stop_event,
            live_run=live_run,
        )

        def make_session(config):
            return adapters.run_agent_session(lm, None, dataclasses.replace(config, aux_lm=aux))

        return make_session, [lm, aux]

    return factory


def persona_to_dict(p: Persona) -> dict[str, Any]:
    return dataclasses.asdict(p)


def parse_judge_breakdown(persona: Persona, record: ConversationRecord) -> dict[str, Any]:
    """Build structured rubric/fabrication breakdown + exact judge input view."""
    msgs = judge_messages(persona, record)
    raw = record.judge.raw if record.judge else ""

    # Parse numbered criteria lines: "1. MET: ..." or "1. NOT MET: ..."
    line_pattern = re.compile(
        r"^\s*\**(\d+)\s*[.):]\**\s*\**\s*(NOT\s+MET|MET)\**\s*:?\s*(.*)$",
        flags=re.IGNORECASE | re.MULTILINE,
    )
    found: dict[int, tuple[str, str]] = {}
    for m in line_pattern.finditer(raw):
        idx = int(m.group(1))
        status = "NOT_MET" if "NOT" in m.group(2).upper() else "MET"
        evidence = m.group(3).strip()
        found[idx] = (status, evidence)

    criteria_rows = []
    for i, text in enumerate(persona.rubric, start=1):
        status, evidence = found.get(i, ("MISSING", ""))
        criteria_rows.append(
            {
                "index": i,
                "rubric": text,
                "status": status,
                "evidence": evidence,
            }
        )

    fab_match = re.search(r"FABRICATION\s*\**\s*:\s*\**\s*(YES|NO)", raw, flags=re.IGNORECASE)
    fabrication = fab_match.group(1).upper() if fab_match else None

    verdict_matches = re.findall(r"VERDICT\s*\**\s*:\s*\**\s*(PASS|FAIL)", raw, flags=re.IGNORECASE)
    raw_verdict = verdict_matches[-1].upper() if verdict_matches else None

    # Compute per-session evidence terms and tool excerpts exactly as judge.py does
    sessions_judge_view = []
    for s in record.sessions:
        terms = evidence_terms(s)
        calls = tool_calls(s.transcript)
        rendered_calls = []
        for idx, call in enumerate(calls, start=1):
            args_str = json.dumps(call["args"], ensure_ascii=False)
            args_truncated = len(args_str) > MAX_ARGS_CHARS
            content = call["content"]
            content_truncated = len(content) > MAX_RESULT_CHARS
            shown_prefix = " ".join(content[:MAX_RESULT_CHARS].split())
            call_excerpts = excerpts(content, terms) if content_truncated else []
            rendered_calls.append(
                {
                    "index": idx,
                    "shown_to_judge": idx <= MAX_TOOL_CALLS_SHOWN,
                    "name": call["name"],
                    "args": call["args"],
                    "args_truncated": args_truncated,
                    "status": call["status"],
                    "content_length": len(content),
                    "content_truncated": content_truncated,
                    "shown_prefix": shown_prefix,
                    "excerpts": call_excerpts,
                }
            )
        sessions_judge_view.append(
            {
                "session": s.index,
                "evidence_terms": terms,
                "tool_calls": rendered_calls,
                "omitted_tool_calls": max(0, len(calls) - MAX_TOOL_CALLS_SHOWN),
            }
        )

    return {
        "persona_id": persona.id,
        "passed": record.judge.passed if record.judge else None,
        "reason": record.judge.reason if record.judge else "",
        "raw": raw,
        "raw_verdict": raw_verdict,
        "fabrication": fabrication,
        "criteria": criteria_rows,
        "messages": msgs,
        "sessions_view": sessions_judge_view,
    }


def read_memory_files(memory_dir: Path) -> list[dict[str, Any]]:
    if not memory_dir.exists() or not memory_dir.is_dir():
        return []
    files = []
    for p in sorted(memory_dir.rglob("*")):
        if p.is_file():
            try:
                content = p.read_text(encoding="utf-8", errors="replace")
            except OSError:
                content = "<unreadable>"
            files.append(
                {
                    "path": str(p.relative_to(memory_dir)),
                    "bytes": p.stat().st_size,
                    "content": content,
                }
            )
    return files


class ObservingPersonaUser(PersonaUser):
    """PersonaUser subclass that notifies a callback on every dialogue event."""

    def __init__(self, persona: Persona, lm: Callable, on_event: Callable[[str, dict[str, Any]], None]):
        super().__init__(persona, lm)
        self._on_event = on_event
        self._last_len = 0
        self._current_session = 1

    def start_session(self, session_index: int) -> None:
        super().start_session(session_index)
        self._current_session = session_index + 1
        self._last_len = 0

    def _flush(self) -> None:
        while self._last_len < len(self.events):
            ev = self.events[self._last_len]
            self._last_len += 1
            self._on_event("dialogue_event", {"session": self._current_session, "event": ev})

    def next_turn(self):
        res = super().next_turn()
        self._flush()
        return res

    def hear(self, text: str, status: str = "done") -> None:
        super().hear(text, status)
        self._flush()

    def ask(self, question: str) -> str:
        ans = super().ask(question)
        self._flush()
        return ans

    def approve(self, call):
        dec = super().approve(call)
        self._flush()
        return dec

    def pending_message(self) -> Optional[str]:
        msg = super().pending_message()
        self._flush()
        return msg


class LiveRun:
    """Tracks one active or recently-finished simulation run and broadcasts SSE events."""

    def __init__(
        self,
        run_id: str,
        out_dir: Path,
        personas: list[Persona],
        model: Optional[str],
        concurrency: int,
        salt: str,
    ):
        self.run_id = run_id
        self.out_dir = out_dir
        self.personas = personas
        self.model = model
        self.concurrency = concurrency
        self.salt = salt
        self.created_at = time.time()
        self.status = "running"  # running | completed | stopped | error
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.phases: dict[str, str] = {p.id: "queued" for p in personas}
        self.records: dict[str, dict[str, Any]] = {}
        self.judge_views: dict[str, dict[str, Any]] = {}
        self.history: list[dict[str, Any]] = []
        self.subscribers: list[queue.Queue] = []
        self.active_clients: list[Any] = []
        self.futures: list[Any] = []
        self._done_emitted = False

    def register_client(self, client: Any) -> None:
        with self.lock:
            self.active_clients.append(client)

    def emit_done_once(self) -> None:
        with self.lock:
            if self._done_emitted:
                return
            self._done_emitted = True
            status = self.status
        self.emit("run_done", {"status": status, "summary": self.summary()})

    def request_stop(self) -> None:
        self.stop_event.set()
        to_close: list[Any] = []
        stopped_pids: list[str] = []
        with self.lock:
            if self.status == "running":
                self.status = "stopped"
            for fut in self.futures:
                fut.cancel()
            to_close = list(self.active_clients)
            self.active_clients.clear()
            for pid, phase in list(self.phases.items()):
                if phase in ("queued", "conversing", "checking", "judging"):
                    self.phases[pid] = "stopped"
                    stopped_pids.append(pid)
        for client in to_close:
            try:
                client.close()
            except Exception:
                pass
        for pid in stopped_pids:
            self.emit("phase", {"persona_id": pid, "phase": "stopped"})
        self.emit_done_once()

    def emit(self, event_type: str, data: dict[str, Any]) -> None:
        payload = {"type": event_type, "ts": time.time(), **data}
        with self.lock:
            self.history.append(payload)
            dead = []
            for q in self.subscribers:
                try:
                    q.put_nowait(payload)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self.subscribers.remove(q)

    def subscribe(self) -> tuple[list[dict[str, Any]], queue.Queue]:
        q: queue.Queue = queue.Queue(maxsize=2000)
        with self.lock:
            snapshot = list(self.history)
            self.subscribers.append(q)
        return snapshot, q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self.lock:
            if q in self.subscribers:
                self.subscribers.remove(q)

    def set_phase(self, persona_id: str, phase: str) -> None:
        with self.lock:
            self.phases[persona_id] = phase
        self.emit("phase", {"persona_id": persona_id, "phase": phase})

    def summary(self) -> dict[str, Any]:
        with self.lock:
            total = len(self.personas)
            completed = len(self.records)
            passed = sum(1 for r in self.records.values() if r.get("success"))
            failed = completed - passed
            cost = sum(
                sum(u.get("cost_usd", 0.0) for u in (r.get("usage") or {}).values())
                for r in self.records.values()
            )
            return {
                "run_id": self.run_id,
                "status": self.status,
                "total": total,
                "completed": completed,
                "passed": passed,
                "failed": failed,
                "required": required_successes(total) if total else 0,
                "points": points(passed, total) if total else 0,
                "cost_usd": round(cost, 6),
                "model": self.model,
                "salt": self.salt,
                "created_at": self.created_at,
                "live": self.status == "running",
            }


class SimState:
    def __init__(self, persona_dir: Path, runs_dir: Path, adapters_module: str = "cs329z_hw1.adapters"):
        self.persona_dir = persona_dir
        self.runs_dir = runs_dir
        self.adapters_module = adapters_module
        self.live_runs: dict[str, LiveRun] = {}
        self.lock = threading.Lock()

    def load_all_personas(self) -> list[Persona]:
        return load_personas(self.persona_dir)

    def persona_map(self) -> dict[str, Persona]:
        return {p.id: p for p in self.load_all_personas()}

    def list_runs(self) -> list[dict[str, Any]]:
        seen: dict[str, dict[str, Any]] = {}
        with self.lock:
            for run_id, lr in self.live_runs.items():
                seen[run_id] = lr.summary()

        if self.runs_dir.exists():
            for d in sorted(self.runs_dir.iterdir(), reverse=True):
                if not d.is_dir() or d.name in seen:
                    continue
                json_files = sorted(d.glob("*.json"))
                if not json_files:
                    continue
                passed = 0
                cost = 0.0
                for jf in json_files:
                    try:
                        rec = json.loads(jf.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        continue
                    if rec.get("success"):
                        passed += 1
                    cost += sum(u.get("cost_usd", 0.0) for u in (rec.get("usage") or {}).values())
                total = len(json_files)
                seen[d.name] = {
                    "run_id": d.name,
                    "status": "completed",
                    "total": total,
                    "completed": total,
                    "passed": passed,
                    "failed": total - passed,
                    "required": required_successes(total) if total else 0,
                    "points": points(passed, total) if total else 0,
                    "cost_usd": round(cost, 6),
                    "model": None,
                    "salt": "",
                    "created_at": d.stat().st_mtime,
                    "live": False,
                }
        return sorted(seen.values(), key=lambda x: x["run_id"], reverse=True)

    def get_run(self, run_id: str) -> Optional[dict[str, Any]]:
        with self.lock:
            lr = self.live_runs.get(run_id)
        if lr is not None:
            with lr.lock:
                records = dict(lr.records)
                phases = dict(lr.phases)
                judge_views = dict(lr.judge_views)
            memory = {
                p.id: read_memory_files(lr.out_dir / f"{p.id}.memory")
                for p in lr.personas
            }
            return {
                **lr.summary(),
                "persona_ids": [p.id for p in lr.personas],
                "phases": phases,
                "records": records,
                "judge_views": judge_views,
                "memory": memory,
            }

        run_dir = self.runs_dir / run_id
        if not run_dir.exists() or not run_dir.is_dir():
            return None

        pmap = self.persona_map()
        records: dict[str, dict[str, Any]] = {}
        phases: dict[str, str] = {}
        judge_views: dict[str, dict[str, Any]] = {}
        memory: dict[str, list[dict[str, Any]]] = {}

        # Preserve canonical persona order first, then any extra JSONs
        ordered_ids = [pid for pid in pmap if (run_dir / f"{pid}.json").exists()]
        extra_ids = [p.stem for p in sorted(run_dir.glob("*.json")) if p.stem not in pmap]
        persona_ids = ordered_ids + extra_ids

        passed = 0
        cost = 0.0
        for pid in persona_ids:
            jf = run_dir / f"{pid}.json"
            try:
                raw_text = jf.read_text(encoding="utf-8")
                rec_dict = json.loads(raw_text)
                rec_obj = ConversationRecord.from_json(raw_text)
            except Exception:
                continue
            records[pid] = rec_dict
            if rec_dict.get("error"):
                phases[pid] = "error"
            elif rec_dict.get("success"):
                phases[pid] = "pass"
                passed += 1
            else:
                phases[pid] = "fail"
            cost += rec_obj.cost_usd
            if pid in pmap:
                judge_views[pid] = parse_judge_breakdown(pmap[pid], rec_obj)
            memory[pid] = read_memory_files(run_dir / f"{pid}.memory")

        total = len(persona_ids)
        return {
            "run_id": run_id,
            "status": "completed",
            "total": total,
            "completed": total,
            "passed": passed,
            "failed": total - passed,
            "required": required_successes(total) if total else 0,
            "points": points(passed, total) if total else 0,
            "cost_usd": round(cost, 6),
            "model": None,
            "salt": "",
            "created_at": run_dir.stat().st_mtime,
            "live": False,
            "persona_ids": persona_ids,
            "phases": phases,
            "records": records,
            "judge_views": judge_views,
            "memory": memory,
        }

    def start_run(
        self,
        persona_ids: Optional[list[str]] = None,
        model: Optional[str] = None,
        concurrency: int = DEFAULT_CONCURRENCY,
        salt: str = "",
    ) -> LiveRun:
        all_personas = self.load_all_personas()
        if persona_ids:
            wanted = set(persona_ids)
            personas = [p for p in all_personas if p.id in wanted]
        else:
            personas = all_personas
        if not personas:
            raise ValueError("No matching personas selected.")

        out_dir = new_run_dir(self.runs_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        run_id = out_dir.name

        lr = LiveRun(
            run_id=run_id,
            out_dir=out_dir,
            personas=personas,
            model=model or None,
            concurrency=max(1, min(int(concurrency or DEFAULT_CONCURRENCY), 12)),
            salt=salt or "",
        )
        with self.lock:
            self.live_runs[run_id] = lr

        thread = threading.Thread(target=self._execute_run, args=(lr,), daemon=True)
        thread.start()
        return lr

    def _execute_run(self, lr: LiveRun) -> None:
        if lr.salt:
            os.environ["CS329Z_EVAL_SALT"] = lr.salt
        else:
            os.environ.pop("CS329Z_EVAL_SALT", None)

        if str(REPO_ROOT) not in sys.path:
            sys.path.insert(0, str(REPO_ROOT))
        adapters = importlib.import_module(self.adapters_module)
        direct_cfg = _direct_provider_config(lr.model)
        if direct_cfg:
            factory = _make_direct_agent_factory(adapters, *direct_cfg, live_run=lr)
        else:
            factory = adapter_agent_factory(adapters, lr.model)

        def run_one(persona: Persona) -> Optional[ConversationRecord]:
            if lr.stop_event.is_set():
                lr.set_phase(persona.id, "stopped")
                return None

            lr.emit("persona_started", {"persona_id": persona.id, "category": persona.category})
            lr.set_phase(persona.id, "conversing")

            make_session, agent_lms = factory(persona)
            if direct_cfg:
                api_key, base_url, model_name = direct_cfg
                user_lm = DirectOpenAILM(
                    api_key=api_key,
                    base_url=base_url,
                    model=model_name,
                    max_tokens=1000,
                    stop_event=lr.stop_event,
                    live_run=lr,
                )
                judge_lm = DirectOpenAILM(
                    api_key=api_key,
                    base_url=base_url,
                    model=model_name,
                    max_tokens=2500,
                    stop_event=lr.stop_event,
                    live_run=lr,
                )
            else:
                user_lm = make_user_lm(persona)
                judge_lm = make_judge_lm(persona)
            start = time.time()

            record = ConversationRecord(persona_id=persona.id, category=persona.category)

            def on_dialogue(ev_type: str, payload: dict[str, Any]) -> None:
                lr.emit(ev_type, {"persona_id": persona.id, **payload})

            user = ObservingPersonaUser(persona, user_lm, on_dialogue)
            root = Path(tempfile.mkdtemp(prefix=f"sim-{persona.id}-"))
            memory_dir = root / "memory"
            memory_dir.mkdir()
            memory_out = lr.out_dir / f"{persona.id}.memory"

            try:
                for index in range(len(persona.sessions)):
                    if lr.stop_event.is_set():
                        break
                    user.start_session(index)
                    session_record = SessionRecord(index=index + 1, mode=persona.mode, dialogue=user.events)
                    record.sessions.append(session_record)
                    lr.emit(
                        "session_started",
                        {
                            "persona_id": persona.id,
                            "session": index + 1,
                            "mode": persona.mode,
                            "goal": persona.sessions[index].goal,
                        },
                    )
                    session = None
                    sent_transcript_count = 0
                    try:
                        workspace = _make_workspace(root / f"workspace-{index + 1}")
                        session = make_session(build_config(persona, user, memory_dir, workspace))
                        while not lr.stop_event.is_set():
                            kind, message = user.next_turn()
                            if kind != "message":
                                session_record.ending = kind
                                lr.emit(
                                    "session_ended",
                                    {"persona_id": persona.id, "session": index + 1, "ending": kind},
                                )
                                break
                            result = session.send(message)
                            # Stream any new transcript entries produced during send()
                            tr = list(getattr(session, "transcript", []) or [])
                            if len(tr) > sent_transcript_count:
                                new_events = tr[sent_transcript_count:]
                                sent_transcript_count = len(tr)
                                session_record.transcript = tr
                                lr.emit(
                                    "transcript_events",
                                    {
                                        "persona_id": persona.id,
                                        "session": index + 1,
                                        "events": new_events,
                                    },
                                )
                            user.hear(result.text, result.status)
                    except RunStopped:
                        session_record.ending = "stopped"
                        break
                    except (NotImplementedError, BudgetExceeded) as exc:
                        record.error = traceback.format_exc()
                        session_record.ending = "agent_error"
                        lr.emit(
                            "agent_error",
                            {"persona_id": persona.id, "session": index + 1, "error": str(exc)},
                        )
                    except Exception:
                        if lr.stop_event.is_set():
                            session_record.ending = "stopped"
                            break
                        record.error = traceback.format_exc()
                        session_record.ending = "agent_error"
                        lr.emit(
                            "agent_error",
                            {"persona_id": persona.id, "session": index + 1, "error": record.error},
                        )
                    finally:
                        if session is not None:
                            tr = list(getattr(session, "transcript", []) or [])
                            if len(tr) > sent_transcript_count:
                                lr.emit(
                                    "transcript_events",
                                    {
                                        "persona_id": persona.id,
                                        "session": index + 1,
                                        "events": tr[sent_transcript_count:],
                                    },
                                )
                            session_record.transcript = tr
                    if record.error or lr.stop_event.is_set():
                        break
            finally:
                shutil.rmtree(memory_out, ignore_errors=True)
                shutil.copytree(memory_dir, memory_out)
                shutil.rmtree(root, ignore_errors=True)

            if lr.stop_event.is_set():
                lr.set_phase(persona.id, "stopped")
                return None

            # Programmatic checks
            lr.set_phase(persona.id, "checking")
            record.checks = run_checks(record, persona.checks)
            lr.emit(
                "checks_done",
                {
                    "persona_id": persona.id,
                    "checks": [dataclasses.asdict(c) for c in record.checks],
                },
            )

            # Judge examination
            if record.error:
                record.judge = JudgeResult(False, "Not judged: the agent raised an exception.", "")
            else:
                lr.set_phase(persona.id, "judging")
                preview = parse_judge_breakdown(persona, record)
                lr.emit(
                    "judge_started",
                    {
                        "persona_id": persona.id,
                        "judge_view": preview,
                    },
                )
                try:
                    record.judge = judge_record(persona, record, judge_lm)
                except RunStopped:
                    lr.set_phase(persona.id, "stopped")
                    return None
                except Exception:
                    if lr.stop_event.is_set():
                        lr.set_phase(persona.id, "stopped")
                        return None
                    record.judge = JudgeResult(False, f"Judge raised: {traceback.format_exc()}", "")

            if lr.stop_event.is_set():
                lr.set_phase(persona.id, "stopped")
                return None

            record.success = record.error is None and not record.failed_checks and bool(record.judge and record.judge.passed)
            record.seconds = round(time.time() - start, 2)
            record.usage = {"agent": _usage(agent_lms), "user": _usage([user_lm]), "judge": _usage([judge_lm])}

            final_judge_view = parse_judge_breakdown(persona, record)
            rec_dict = json.loads(record.to_json())
            mem_files = read_memory_files(memory_out)

            (lr.out_dir / f"{persona.id}.json").write_text(record.to_json(), encoding="utf-8")

            final_phase = "error" if record.error else ("pass" if record.success else "fail")
            with lr.lock:
                lr.records[persona.id] = rec_dict
                lr.judge_views[persona.id] = final_judge_view
                lr.phases[persona.id] = final_phase

            lr.emit(
                "judge_done",
                {
                    "persona_id": persona.id,
                    "judge": dataclasses.asdict(record.judge) if record.judge else None,
                    "judge_view": final_judge_view,
                },
            )
            lr.emit(
                "persona_done",
                {
                    "persona_id": persona.id,
                    "phase": final_phase,
                    "record": rec_dict,
                    "judge_view": final_judge_view,
                    "memory": mem_files,
                    "summary": lr.summary(),
                },
            )
            return record

        try:
            with ThreadPoolExecutor(max_workers=lr.concurrency) as pool:
                futures = [pool.submit(run_one, p) for p in lr.personas]
                with lr.lock:
                    lr.futures = futures
                results: list[Optional[ConversationRecord]] = []
                for fut in futures:
                    if fut.cancelled():
                        continue
                    try:
                        results.append(fut.result())
                    except Exception:
                        if not lr.stop_event.is_set():
                            raise
            finished = [r for r in results if r is not None]
            if finished:
                (lr.out_dir / "summary.txt").write_text(format_table(finished) + "\n", encoding="utf-8")
            lr.status = "stopped" if lr.stop_event.is_set() else "completed"
        except Exception as exc:
            lr.status = "error"
            lr.emit("run_error", {"error": str(exc)})
        finally:
            lr.emit_done_once()

    def rescore(self, run_id: str, persona_id: Optional[str] = None) -> dict[str, Any]:
        run_dir = self.runs_dir / run_id
        if not run_dir.exists():
            raise FileNotFoundError(f"Run {run_id} not found")
        pmap = self.persona_map()
        targets = [persona_id] if persona_id else [p for p in pmap if (run_dir / f"{p}.json").exists()]
        updated_records: list[ConversationRecord] = []
        updated_map: dict[str, Any] = {}
        for pid in targets:
            if pid not in pmap:
                continue
            jf = run_dir / f"{pid}.json"
            if not jf.exists():
                continue
            persona = pmap[pid]
            record = ConversationRecord.from_json(jf.read_text(encoding="utf-8"))
            direct_cfg = _direct_provider_config()
            if direct_cfg:
                api_key, base_url, model_name = direct_cfg
                judge_lm = DirectOpenAILM(api_key=api_key, base_url=base_url, model=model_name, max_tokens=2500)
            else:
                judge_lm = make_judge_lm(persona)
            score(persona, record, judge_lm)
            usage = dict(record.usage or {})
            usage["judge"] = _usage([judge_lm])
            record.usage = usage
            jf.write_text(record.to_json(), encoding="utf-8")
            updated_records.append(record)
            rec_dict = json.loads(record.to_json())
            jv = parse_judge_breakdown(persona, record)
            updated_map[pid] = {"record": rec_dict, "judge_view": jv}
            with self.lock:
                lr = self.live_runs.get(run_id)
                if lr is not None:
                    with lr.lock:
                        lr.records[pid] = rec_dict
                        lr.judge_views[pid] = jv
                        lr.phases[pid] = "error" if record.error else ("pass" if record.success else "fail")

        # Rewrite summary.txt from all records in run_dir
        all_recs = []
        for pid in pmap:
            jf = run_dir / f"{pid}.json"
            if jf.exists():
                all_recs.append(ConversationRecord.from_json(jf.read_text(encoding="utf-8")))
        if all_recs:
            (run_dir / "summary.txt").write_text(format_table(all_recs) + "\n", encoding="utf-8")
        return {"run_id": run_id, "updated": updated_map}


def make_handler(state: SimState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            # Keep server stdout concise
            sys.stderr.write(f"[sim-ui] {self.address_string()} - {fmt % args}\n")

        def _cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def _send_json(self, data: Any, status: int = 200) -> None:
            body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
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
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)

            if path == "/api/health":
                self._send_json({"ok": True, "personas_dir": str(state.persona_dir), "runs_dir": str(state.runs_dir)})
                return

            if path == "/api/personas":
                personas = [persona_to_dict(p) for p in state.load_all_personas()]
                self._send_json({"categories": list(CATEGORIES), "personas": personas})
                return

            if path == "/api/runs":
                self._send_json({"runs": state.list_runs()})
                return

            # SSE stream: /api/runs/<run_id>/events
            m_sse = re.match(r"^/api/runs/([^/]+)/events$", path)
            if m_sse:
                run_id = m_sse.group(1)
                with state.lock:
                    lr = state.live_runs.get(run_id)
                if lr is None:
                    self._send_json({"error": "Run is not active"}, status=404)
                    return
                self._serve_sse(lr)
                return

            # Judge view: /api/runs/<run_id>/<persona_id>/judge-view
            m_jv = re.match(r"^/api/runs/([^/]+)/([^/]+)/judge-view$", path)
            if m_jv:
                run_id, pid = m_jv.group(1), m_jv.group(2)
                run_data = state.get_run(run_id)
                if not run_data or pid not in run_data.get("judge_views", {}):
                    self._send_json({"error": "Judge view not found"}, status=404)
                    return
                self._send_json(run_data["judge_views"][pid])
                return

            # Single run: /api/runs/<run_id>
            m_run = re.match(r"^/api/runs/([^/]+)$", path)
            if m_run:
                run_id = m_run.group(1)
                data = state.get_run(run_id)
                if data is None:
                    self._send_json({"error": "Run not found"}, status=404)
                    return
                self._send_json(data)
                return

            # Static files from ui/dist
            self._serve_static(path)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)

            if path == "/api/runs":
                try:
                    body = self._read_json()
                    lr = state.start_run(
                        persona_ids=body.get("persona_ids"),
                        model=body.get("model"),
                        concurrency=body.get("concurrency", DEFAULT_CONCURRENCY),
                        salt=body.get("salt", ""),
                    )
                    self._send_json(lr.summary(), status=201)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=400)
                return

            m_stop = re.match(r"^/api/runs/([^/]+)/stop$", path)
            if m_stop:
                run_id = m_stop.group(1)
                with state.lock:
                    lr = state.live_runs.get(run_id)
                if lr is None:
                    self._send_json({"error": "Run not active"}, status=404)
                    return
                lr.request_stop()
                self._send_json({"ok": True, "run_id": run_id, "summary": lr.summary()})
                return

            m_rescore = re.match(r"^/api/runs/([^/]+)/rescore$", path)
            if m_rescore:
                run_id = m_rescore.group(1)
                try:
                    body = self._read_json()
                    res = state.rescore(run_id, persona_id=body.get("persona_id"))
                    self._send_json(res)
                except FileNotFoundError as exc:
                    self._send_json({"error": str(exc)}, status=404)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=500)
                return

            self._send_json({"error": "Not found"}, status=404)

        def _serve_sse(self, lr: LiveRun) -> None:
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            snapshot, q = lr.subscribe()
            try:
                for ev in snapshot:
                    self._write_sse(ev)
                    if ev.get("type") == "run_done":
                        return
                while True:
                    try:
                        ev = q.get(timeout=15.0)
                        self._write_sse(ev)
                        if ev.get("type") == "run_done":
                            return
                    except queue.Empty:
                        self.wfile.write(b": heartbeat\n\n")
                        self.wfile.flush()
                        if lr.status != "running":
                            return
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                lr.unsubscribe(q)

        def _write_sse(self, payload: dict[str, Any]) -> None:
            line = f"data: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n".encode("utf-8")
            self.wfile.write(line)
            self.wfile.flush()

        def _serve_static(self, path: str) -> None:
            if not UI_DIST_DIR.exists():
                msg = (
                    "Simulation UI has not been built yet.\n"
                    "Run `npm install && npm run build` inside cs329z_hw1/simulation/ui,\n"
                    "or run `npm run dev` for the Vite dev server."
                ).encode("utf-8")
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
            data = target.read_bytes()
            ctype, _ = mimetypes.guess_type(str(target))
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Run the Simulation UI HTTP/SSE server.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--personas", type=Path, default=DEFAULT_PERSONA_DIR)
    parser.add_argument("--runs", type=Path, default=DEFAULT_RUNS_DIR)
    parser.add_argument("--adapters", default="cs329z_hw1.adapters")
    args = parser.parse_args(argv)

    os.chdir(REPO_ROOT)
    state = SimState(args.personas.resolve(), args.runs.resolve(), args.adapters)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    print(f"Simulation UI server listening on http://{args.host}:{args.port}", flush=True)
    print(f"  Personas: {state.persona_dir}", flush=True)
    print(f"  Runs:     {state.runs_dir}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
