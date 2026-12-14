from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from src.activities import (
    check_existing_archive,
    download_enron_archive,
    extract_and_index_emails,
)
from src.models import DownloadRequest
from src.workflows import EnronDownloadWorkflow


@pytest.mark.asyncio
async def test_enron_download_unpack_and_idempotency(tmp_path: Path) -> None:
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(
            env.client,
            task_queue="test-enron-dl",
            workflows=[EnronDownloadWorkflow],
            activities=[
                check_existing_archive,
                download_enron_archive,
                extract_and_index_emails,
            ],
        ):
            req = DownloadRequest(
                destination_dir=str(tmp_path),
                test_mode=True,
                verify_tar=True,
                extract_emails=True,
            )

            # First run: downloads synthetic tar.gz, unpacks uncompressed emails, builds FTS5 index
            res1 = await env.client.execute_workflow(
                EnronDownloadWorkflow.run,
                req,
                id="wf-enron-test-1",
                task_queue="test-enron-dl",
            )
            assert res1.status == "completed"
            assert res1.skipped_existing is False
            assert res1.tar_files > 100
            assert res1.extracted_files == res1.tar_files
            assert res1.mailbox_count == 8
            assert Path(res1.archive_path).exists()
            assert Path(res1.manifest_path).exists()
            assert Path(res1.index_db_path).exists()

            # Verify uncompressed files exist on disk and match SQLite review index
            conn = sqlite3.connect(res1.index_db_path)
            count = conn.execute("SELECT COUNT(*) FROM emails").fetchone()[0]
            first_rel = conn.execute("SELECT rel_path FROM emails LIMIT 1").fetchone()[0]
            edges = conn.execute("SELECT COUNT(*) FROM edges").fetchone()[0]
            conn.close()

            assert count == res1.extracted_files
            assert edges > 0
            assert (Path(res1.uncompressed_dir) / first_rel).exists()

            # Second run: idempotent skip
            res2 = await env.client.execute_workflow(
                EnronDownloadWorkflow.run,
                req,
                id="wf-enron-test-2",
                task_queue="test-enron-dl",
            )
            assert res2.status == "completed"
            assert res2.skipped_existing is True
            assert res2.sha256 == res1.sha256
