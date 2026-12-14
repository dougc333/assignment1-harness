from __future__ import annotations

import email
import email.policy
import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from temporalio.client import Client, WorkflowExecutionStatus

from src.activities import progress_file_path
from src.models import (
    DEFAULT_ARCHIVE_NAME,
    DEFAULT_DESTINATION_DIR,
    DEFAULT_ENRON_URL,
    DEFAULT_TASK_QUEUE,
    DEFAULT_TEMPORAL_ADDRESS,
    DownloadRequest,
)
from src.workflows import EnronDownloadWorkflow

TEMPORAL_ADDRESS = os.environ.get("TEMPORAL_ADDRESS", DEFAULT_TEMPORAL_ADDRESS)
TEMPORAL_UI_URL = os.environ.get("TEMPORAL_UI_URL", "http://localhost:8233")
TASK_QUEUE = os.environ.get("TEMPORAL_TASK_QUEUE", DEFAULT_TASK_QUEUE)
DESTINATION_DIR = Path(os.environ.get("ENRON_DATA_DIR", DEFAULT_DESTINATION_DIR))

app = FastAPI(title="Enron Temporal Download & Uncompressed Email Review API", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_client: Client | None = None


async def get_temporal_client() -> Client:
    global _client
    if _client is None:
        _client = await Client.connect(TEMPORAL_ADDRESS)
    return _client


def _db_path() -> Path:
    return DESTINATION_DIR / "index" / "enron_review.db"


def _uncompressed_dir() -> Path:
    return DESTINATION_DIR / "uncompressed"


def _open_db() -> sqlite3.Connection:
    path = _db_path()
    if not path.exists():
        raise HTTPException(
            status_code=404,
            detail="No uncompressed email index yet. Run the Temporal download & unpack workflow first.",
        )
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    return conn


def _read_progress_file(workflow_id: str) -> dict:
    p = progress_file_path(DESTINATION_DIR, workflow_id)
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _status_name(status: WorkflowExecutionStatus | None) -> str:
    if status is None:
        return "UNKNOWN"
    return status.name


def _with_final_stage(progress: dict, status: str) -> dict:
    """A stopped run's last progress write still says "downloading"; report how it ended."""
    if status in ("RUNNING", "COMPLETED", "UNKNOWN"):
        return progress
    return {**progress, "stage": status.lower(), "message": f"Workflow {status.lower()}."}


class StartDownloadBody(BaseModel):
    url: str = DEFAULT_ENRON_URL
    archive_name: str = DEFAULT_ARCHIVE_NAME
    force_redownload: bool = False
    verify_tar: bool = True
    extract_emails: bool = True
    extract_limit: int = 0
    expected_sha256: str | None = None
    test_mode: bool = False


class ReviewUpdateBody(BaseModel):
    review_status: str  # unreviewed | reviewed | flagged | relevant
    review_note: str = ""


@app.get("/api/health")
async def health() -> dict[str, Any]:
    temporal_ok = False
    temporal_error = ""
    try:
        await get_temporal_client()
        temporal_ok = True
    except Exception as exc:
        temporal_error = str(exc)

    manifest_path = DESTINATION_DIR / "bronze" / "bronze_manifest.json"
    manifest = None
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            manifest = None

    return {
        "ok": True,
        "temporal_connected": temporal_ok,
        "temporal_address": TEMPORAL_ADDRESS,
        "temporal_ui_url": TEMPORAL_UI_URL,
        "temporal_error": temporal_error,
        "task_queue": TASK_QUEUE,
        "destination_dir": str(DESTINATION_DIR),
        "index_ready": _db_path().exists(),
        "manifest": manifest,
    }


@app.post("/api/downloads/start")
async def start_download(body: StartDownloadBody) -> dict[str, Any]:
    try:
        client = await get_temporal_client()
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Cannot connect to Temporal at {TEMPORAL_ADDRESS}: {exc}",
        )

    # Runs share one archive directory and index, so only one may be active.
    async for running in client.list_workflows(
        'WorkflowType="EnronDownloadWorkflow" AND ExecutionStatus="Running"'
    ):
        raise HTTPException(
            status_code=409,
            detail=f"A crawl is already running ({running.id}). Cancel it or wait for it to finish.",
        )

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    suffix = uuid.uuid4().hex[:6]
    mode_tag = "test" if body.test_mode else "full"
    workflow_id = f"enron-download-{mode_tag}-{ts}-{suffix}"

    req = DownloadRequest(
        url=body.url,
        destination_dir=str(DESTINATION_DIR),
        archive_name=body.archive_name,
        force_redownload=body.force_redownload,
        verify_tar=body.verify_tar,
        extract_emails=body.extract_emails,
        extract_limit=body.extract_limit,
        expected_sha256=body.expected_sha256,
        test_mode=body.test_mode,
    )

    handle = await client.start_workflow(
        EnronDownloadWorkflow.run,
        req,
        id=workflow_id,
        task_queue=TASK_QUEUE,
    )

    return {
        "workflow_id": handle.id,
        "run_id": handle.first_execution_run_id,
        "task_queue": TASK_QUEUE,
        "destination_dir": str(DESTINATION_DIR),
        "temporal_ui_url": f"{TEMPORAL_UI_URL}/namespaces/default/workflows/{handle.id}",
    }


@app.get("/api/downloads")
async def list_downloads(limit: int = 20) -> dict[str, Any]:
    try:
        client = await get_temporal_client()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Temporal unavailable: {exc}")

    items: list[dict[str, Any]] = []
    async for wf in client.list_workflows('WorkflowType="EnronDownloadWorkflow"'):
        prog = _read_progress_file(wf.id)
        items.append(
            {
                "workflow_id": wf.id,
                "run_id": wf.run_id,
                "status": _status_name(wf.status),
                "start_time": wf.start_time.isoformat() if wf.start_time else None,
                "close_time": wf.close_time.isoformat() if wf.close_time else None,
                "temporal_ui_url": f"{TEMPORAL_UI_URL}/namespaces/default/workflows/{wf.id}",
                "progress": _with_final_stage(prog, _status_name(wf.status)),
            }
        )
        if len(items) >= limit:
            break
    return {"workflows": items}


@app.get("/api/downloads/{workflow_id}")
async def get_download_status(workflow_id: str) -> dict[str, Any]:
    try:
        client = await get_temporal_client()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Temporal unavailable: {exc}")

    handle = client.get_workflow_handle(workflow_id)
    try:
        desc = await handle.describe()
    except Exception as exc:
        raise HTTPException(status_code=404, detail=f"Workflow not found: {exc}")

    query_progress: dict = {}
    try:
        query_progress = await handle.query(EnronDownloadWorkflow.get_progress)
    except Exception:
        query_progress = {}

    file_progress = _read_progress_file(workflow_id)
    merged = {**query_progress, **file_progress}

    result_data = None
    if desc.status == WorkflowExecutionStatus.COMPLETED:
        try:
            res = await handle.result()
            result_data = res if isinstance(res, dict) else res.__dict__
        except Exception:
            result_data = None

    return {
        "workflow_id": workflow_id,
        "run_id": desc.run_id,
        "status": _status_name(desc.status),
        "start_time": desc.start_time.isoformat() if desc.start_time else None,
        "close_time": desc.close_time.isoformat() if desc.close_time else None,
        "temporal_ui_url": f"{TEMPORAL_UI_URL}/namespaces/default/workflows/{workflow_id}",
        "progress": _with_final_stage(merged, _status_name(desc.status)),
        "result": result_data,
    }


@app.post("/api/downloads/{workflow_id}/cancel")
async def cancel_download(workflow_id: str) -> dict[str, Any]:
    try:
        client = await get_temporal_client()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Temporal unavailable: {exc}")

    handle = client.get_workflow_handle(workflow_id)
    try:
        await handle.cancel()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to cancel workflow: {exc}")
    return {"workflow_id": workflow_id, "cancel_requested": True}


# ---------------------------------------------------------------------------
# Uncompressed Email Review & Open-Source Visualization Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/emails/facets")
def get_email_facets() -> dict[str, Any]:
    conn = _open_db()
    try:
        total = conn.execute("SELECT COUNT(*) FROM emails").fetchone()[0]
        mailboxes = [
            {"name": r["mailbox"], "count": r["c"]}
            for r in conn.execute(
                "SELECT mailbox, COUNT(*) AS c FROM emails GROUP BY mailbox ORDER BY c DESC LIMIT 200"
            ).fetchall()
        ]
        folders = [
            {"name": r["folder"], "count": r["c"]}
            for r in conn.execute(
                "SELECT folder, COUNT(*) AS c FROM emails GROUP BY folder ORDER BY c DESC LIMIT 40"
            ).fetchall()
        ]
        review_counts = {
            r["review_status"]: r["c"]
            for r in conn.execute(
                "SELECT review_status, COUNT(*) AS c FROM emails GROUP BY review_status"
            ).fetchall()
        }
        return {
            "total_emails": total,
            "uncompressed_dir": str(_uncompressed_dir()),
            "mailboxes": mailboxes,
            "folders": folders,
            "review_counts": review_counts,
        }
    finally:
        conn.close()


@app.get("/api/emails")
def list_emails(
    q: str = "",
    mailbox: str = "",
    folder: str = "",
    year_month: str = "",
    sender: str = "",
    review_status: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(40, ge=1, le=200),
) -> dict[str, Any]:
    conn = _open_db()
    try:
        where: list[str] = []
        params: list[Any] = []
        use_fts = bool(q.strip())

        if use_fts:
            safe_q = " ".join(
                f'"{tok}"'
                for tok in q.replace('"', " ").split()
                if tok.strip()
            )
            if safe_q:
                where.append("e.id IN (SELECT rowid FROM emails_fts WHERE emails_fts MATCH ?)")
                params.append(safe_q)
        if mailbox:
            where.append("e.mailbox = ?")
            params.append(mailbox)
        if folder:
            where.append("e.folder = ?")
            params.append(folder)
        if year_month:
            where.append("e.year_month = ?")
            params.append(year_month)
        if sender:
            where.append("(e.from_addr = ? OR e.to_addrs LIKE ?)")
            params.extend([sender.lower(), f"%{sender.lower()}%"])
        if review_status:
            where.append("e.review_status = ?")
            params.append(review_status)

        where_sql = ("WHERE " + " AND ".join(where)) if where else ""
        total = conn.execute(
            f"SELECT COUNT(*) FROM emails e {where_sql}", params
        ).fetchone()[0]

        offset = (page - 1) * page_size
        rows = conn.execute(
            f"""SELECT e.id, e.mailbox, e.folder, e.rel_path, e.message_id,
                       e.from_addr, e.to_addrs, e.subject, e.date_raw, e.date_iso,
                       e.year_month, e.body_preview, e.byte_size,
                       e.review_status, e.review_note
                FROM emails e
                {where_sql}
                ORDER BY e.date_iso DESC, e.id ASC
                LIMIT ? OFFSET ?""",
            [*params, page_size, offset],
        ).fetchall()

        return {
            "total": total,
            "page": page,
            "page_size": page_size,
            "items": [dict(r) for r in rows],
        }
    finally:
        conn.close()


@app.get("/api/emails/{email_id}")
def get_email_detail(email_id: int) -> dict[str, Any]:
    conn = _open_db()
    try:
        row = conn.execute("SELECT * FROM emails WHERE id = ?", (email_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail=f"Email {email_id} not found")
        record = dict(row)
    finally:
        conn.close()

    disk_path = (_uncompressed_dir() / record["rel_path"]).resolve()
    if not str(disk_path).startswith(str(_uncompressed_dir().resolve())) or not disk_path.exists():
        raise HTTPException(
            status_code=404,
            detail=f"Uncompressed file missing on disk: {record['rel_path']}",
        )

    raw_bytes = disk_path.read_bytes()
    raw_text = raw_bytes.decode("utf-8", errors="replace")
    msg = email.message_from_bytes(raw_bytes, policy=email.policy.compat32)
    headers = [{"name": k, "value": str(v)} for k, v in msg.items()]

    body = ""
    try:
        payload = msg.get_payload(decode=True)
        if isinstance(payload, bytes):
            body = payload.decode("utf-8", errors="replace")
        else:
            body = str(msg.get_payload() or "")
    except Exception:
        body = raw_text

    return {
        **record,
        "disk_path": str(disk_path),
        "headers": headers,
        "body": body,
        "raw_source": raw_text,
    }


@app.patch("/api/emails/{email_id}/review")
def update_email_review(email_id: int, body: ReviewUpdateBody) -> dict[str, Any]:
    allowed = {"unreviewed", "reviewed", "flagged", "relevant"}
    if body.review_status not in allowed:
        raise HTTPException(status_code=400, detail=f"Invalid review_status; choose from {sorted(allowed)}")

    conn = _open_db()
    try:
        cur = conn.execute(
            "UPDATE emails SET review_status = ?, review_note = ? WHERE id = ?",
            (body.review_status, body.review_note, email_id),
        )
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail=f"Email {email_id} not found")
        row = conn.execute("SELECT * FROM emails WHERE id = ?", (email_id,)).fetchone()
        return dict(row)
    finally:
        conn.close()


@app.get("/api/visualizations")
def get_visualizations() -> dict[str, Any]:
    """Return aggregated datasets for open-source Enron visualizations:
    1. Monthly volume timeline
    2. Top custodians / mailboxes
    3. Folder distribution
    4. Top senders
    5. Sender-recipient communication network (nodes + weighted edges)
    """
    conn = _open_db()
    try:
        total = conn.execute("SELECT COUNT(*) FROM emails").fetchone()[0]
        total_bytes = conn.execute("SELECT COALESCE(SUM(byte_size), 0) FROM emails").fetchone()[0]
        distinct_mailboxes = conn.execute("SELECT COUNT(DISTINCT mailbox) FROM emails").fetchone()[0]
        distinct_senders = conn.execute(
            "SELECT COUNT(DISTINCT from_addr) FROM emails WHERE from_addr != ''"
        ).fetchone()[0]

        timeline = [
            {"month": r["year_month"], "count": r["c"]}
            for r in conn.execute(
                """SELECT year_month, COUNT(*) AS c
                   FROM emails
                   WHERE year_month != ''
                   GROUP BY year_month
                   ORDER BY year_month ASC"""
            ).fetchall()
        ]

        top_mailboxes = [
            {"mailbox": r["mailbox"], "count": r["c"]}
            for r in conn.execute(
                "SELECT mailbox, COUNT(*) AS c FROM emails GROUP BY mailbox ORDER BY c DESC LIMIT 15"
            ).fetchall()
        ]

        top_folders = [
            {"folder": r["folder"], "count": r["c"]}
            for r in conn.execute(
                "SELECT folder, COUNT(*) AS c FROM emails GROUP BY folder ORDER BY c DESC LIMIT 10"
            ).fetchall()
        ]

        top_senders = [
            {"sender": r["from_addr"], "count": r["c"]}
            for r in conn.execute(
                """SELECT from_addr, COUNT(*) AS c
                   FROM emails
                   WHERE from_addr != ''
                   GROUP BY from_addr
                   ORDER BY c DESC
                   LIMIT 12"""
            ).fetchall()
        ]

        # Communication network: top weighted directed edges among active Enron communicators
        edge_rows = conn.execute(
            """SELECT source, target, weight
               FROM edges
               ORDER BY weight DESC
               LIMIT 45"""
        ).fetchall()

        node_degree: dict[str, int] = {}
        edges = []
        for r in edge_rows:
            s, t, w = r["source"], r["target"], int(r["weight"])
            node_degree[s] = node_degree.get(s, 0) + w
            node_degree[t] = node_degree.get(t, 0) + w
            edges.append({"source": s, "target": t, "weight": w})

        nodes = [
            {
                "id": addr,
                "label": addr.split("@")[0],
                "volume": vol,
            }
            for addr, vol in sorted(node_degree.items(), key=lambda kv: -kv[1])[:24]
        ]
        node_ids = {n["id"] for n in nodes}
        filtered_edges = [e for e in edges if e["source"] in node_ids and e["target"] in node_ids]

        return {
            "summary": {
                "total_emails": total,
                "total_bytes": total_bytes,
                "distinct_mailboxes": distinct_mailboxes,
                "distinct_senders": distinct_senders,
            },
            "timeline": timeline,
            "top_mailboxes": top_mailboxes,
            "top_folders": top_folders,
            "top_senders": top_senders,
            "network": {
                "nodes": nodes,
                "edges": filtered_edges,
            },
        }
    finally:
        conn.close()
