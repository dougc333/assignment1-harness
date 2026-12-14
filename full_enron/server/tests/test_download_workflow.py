from __future__ import annotations

import asyncio
import hashlib
import io
import sqlite3
import tarfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from temporalio.client import WorkflowFailureError
from temporalio.exceptions import CancelledError
from temporalio.testing import WorkflowEnvironment

from src import activities
from src.models import DownloadRequest
from src.worker import build_worker
from src.workflows import EnronDownloadWorkflow

QUEUE = "test-enron-dl"


@contextmanager
def archive_server():
    """Local stand-in for the CMU server. Mutate `state` to change what it serves."""
    state = {"body": b"", "etag": True, "trickle": False, "bodies_sent": 0}
    closing = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            body = state["body"]
            tag = f'"{hashlib.sha256(body).hexdigest()}"'
            if state["etag"] and self.headers.get("If-None-Match") == tag:
                self.send_response(304)
                self.end_headers()
                return
            self.send_response(200)
            if state["etag"]:
                self.send_header("ETag", tag)
            if state["trickle"]:  # never finishes, so only a cancel can end it
                self.end_headers()
                try:
                    while not closing.wait(0.05):
                        self.wfile.write(b"x" * 4096)
                        self.wfile.flush()
                except OSError:
                    pass
                return
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            state["bodies_sent"] += 1

        def log_message(self, *args) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield state, f"http://127.0.0.1:{server.server_port}/corpus.tar.gz"
    finally:
        closing.set()
        server.shutdown()
        server.server_close()


def make_archive(*subjects: str) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for i, subject in enumerate(subjects):
            body = (
                f"From: a@enron.com\r\nTo: b@enron.com\r\nSubject: {subject}\r\n\r\nhi\r\n"
            ).encode()
            info = tarfile.TarInfo(f"maildir/lay-k/inbox/{i}.")
            info.size = len(body)
            tf.addfile(info, io.BytesIO(body))
    return buf.getvalue()


def stored_archives(root: Path) -> list[Path]:
    return sorted((root / "bronze").glob("*.tar.gz"))


@pytest.fixture
async def crawl():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with build_worker(env.client, QUEUE):
            count = 0

            async def start(req: DownloadRequest):
                nonlocal count
                count += 1
                return await env.client.start_workflow(
                    EnronDownloadWorkflow.run, req, id=f"wf-{count}", task_queue=QUEUE
                )

            yield start


async def wait_until(condition, timeout: float = 15) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.05)


async def assert_canceled(handle) -> None:
    await handle.cancel()
    with pytest.raises(WorkflowFailureError) as failure:
        await asyncio.wait_for(handle.result(), timeout=15)
    assert isinstance(failure.value.cause, CancelledError)


async def test_download_unpack_and_recrawl(tmp_path: Path, crawl) -> None:
    req = DownloadRequest(destination_dir=str(tmp_path), test_mode=True)

    res1 = await (await crawl(req)).result()
    assert res1.status == "completed"
    assert res1.skipped_existing is False
    assert res1.tar_files > 100
    assert res1.extracted_files == res1.tar_files
    assert res1.mailbox_count == 8

    conn = sqlite3.connect(res1.index_db_path)
    count = conn.execute("SELECT COUNT(*) FROM emails").fetchone()[0]
    first_rel = conn.execute("SELECT rel_path FROM emails LIMIT 1").fetchone()[0]
    edges = conn.execute("SELECT COUNT(*) FROM edges").fetchone()[0]
    conn.close()
    assert count == res1.extracted_files
    assert edges > 0
    assert (Path(res1.uncompressed_dir) / first_rel).exists()

    # A plain recrawl and a forced one both point back at the first download.
    for force in (False, True):
        req.force_redownload = force
        res = await (await crawl(req)).result()
        assert res.skipped_existing is True
        assert res.original_workflow_id == "wf-1"
        assert res.archive_path == res1.archive_path
        assert res.extracted_files == res1.extracted_files
        assert stored_archives(tmp_path) == [Path(res1.archive_path)]


@pytest.mark.parametrize("etag", [True, False])
async def test_recrawl_of_unchanged_document_adds_no_copy(tmp_path: Path, crawl, etag) -> None:
    with archive_server() as (server, url):
        server.update(body=make_archive("one"), etag=etag)
        req = DownloadRequest(url=url, destination_dir=str(tmp_path))
        first = await (await crawl(req)).result()
        again = await (await crawl(req)).result()

        assert again.skipped_existing is True
        assert again.original_workflow_id == "wf-1"
        assert again.original_downloaded_at
        assert again.archive_path == first.archive_path
        assert stored_archives(tmp_path) == [Path(first.archive_path)]
        assert server["bodies_sent"] == 1
        assert not list((tmp_path / "bronze").glob("*.part*"))


async def test_same_content_elsewhere_is_referenced(tmp_path: Path, crawl) -> None:
    with archive_server() as (server, url):
        server.update(body=make_archive("one"))
        req = DownloadRequest(url=url, destination_dir=str(tmp_path))
        first = await (await crawl(req)).result()

        req.url = url + "?mirror"
        req.archive_name = "mirror.tar.gz"
        mirrored = await (await crawl(req)).result()
        assert mirrored.original_workflow_id == "wf-1"
        assert mirrored.archive_path == first.archive_path
        assert stored_archives(tmp_path) == [Path(first.archive_path)]


async def test_changed_document_keeps_the_original(tmp_path: Path, crawl) -> None:
    with archive_server() as (server, url):
        old, new = make_archive("one"), make_archive("one", "two")
        server.update(body=old)
        req = DownloadRequest(url=url, destination_dir=str(tmp_path))
        first = await (await crawl(req)).result()

        server.update(body=new)
        changed = await (await crawl(req)).result()
        assert changed.skipped_existing is False
        assert changed.extracted_files == 2
        assert Path(first.archive_path).read_bytes() == old
        assert Path(changed.archive_path).read_bytes() == new

        # Going back to the old content references the first copy and re-indexes it.
        server.update(body=old)
        reverted = await (await crawl(req)).result()
        assert reverted.original_workflow_id == "wf-1"
        assert reverted.archive_path == first.archive_path
        assert reverted.extracted_files == 1
        assert len(stored_archives(tmp_path)) == 2


async def test_cancel_during_download(tmp_path: Path, crawl) -> None:
    with archive_server() as (server, url):
        server.update(trickle=True)
        req = DownloadRequest(url=url, destination_dir=str(tmp_path), chunk_size_bytes=1024)
        handle = await crawl(req)
        bronze = tmp_path / "bronze"
        await wait_until(lambda: any(p.stat().st_size for p in bronze.glob("*.part")))

        await assert_canceled(handle)

        [part] = bronze.glob("*.part")
        size = part.stat().st_size
        await asyncio.sleep(0.5)
        assert part.stat().st_size == size, "download kept running after cancel"
        assert stored_archives(tmp_path) == []
        assert activities.load_registry(tmp_path) == []


async def test_cancel_during_extraction(tmp_path: Path, crawl, monkeypatch) -> None:
    parse = activities._parse_rfc822_summary

    def slow_parse(raw: bytes) -> dict:
        time.sleep(0.05)
        return parse(raw)

    monkeypatch.setattr(activities, "_parse_rfc822_summary", slow_parse)
    handle = await crawl(DownloadRequest(destination_dir=str(tmp_path), test_mode=True))
    unpacked = tmp_path / "uncompressed"
    await wait_until(lambda: any(p.is_file() for p in unpacked.rglob("*")))

    await assert_canceled(handle)

    count = sum(p.is_file() for p in unpacked.rglob("*"))
    await asyncio.sleep(0.5)
    assert sum(p.is_file() for p in unpacked.rglob("*")) == count, "extraction kept running"
    assert not (tmp_path / "bronze" / "bronze_manifest.json").exists()
    assert list((tmp_path / "index").glob("*")) == []
