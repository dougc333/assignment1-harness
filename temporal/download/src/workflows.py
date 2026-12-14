from __future__ import annotations

from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy

with workflow.unsafe.imports_passed_through():
    from src.activities import (
        check_existing_archive,
        download_enron_archive,
        extract_and_index_emails,
    )
    from src.models import (
        CheckExistingInput,
        DownloadActivityInput,
        DownloadRequest,
        DownloadResult,
        ExtractAndIndexInput,
    )


@workflow.defn
class EnronDownloadWorkflow:
    def __init__(self) -> None:
        self._stage: str = "queued"
        self._message: str = "Workflow queued."
        self._archive_path: str = ""
        self._manifest_path: str = ""
        self._uncompressed_dir: str = ""
        self._index_db_path: str = ""
        self._bytes_size: int = 0
        self._sha256: str = ""
        self._tar_files: int = 0
        self._extracted_files: int = 0
        self._mailbox_count: int = 0
        self._skipped_existing: bool = False

    @workflow.query
    def get_progress(self) -> dict:
        return {
            "stage": self._stage,
            "message": self._message,
            "archive_path": self._archive_path,
            "manifest_path": self._manifest_path,
            "uncompressed_dir": self._uncompressed_dir,
            "index_db_path": self._index_db_path,
            "bytes_size": self._bytes_size,
            "sha256": self._sha256,
            "tar_files": self._tar_files,
            "extracted_files": self._extracted_files,
            "mailbox_count": self._mailbox_count,
            "skipped_existing": self._skipped_existing,
        }

    @workflow.run
    async def run(self, req: DownloadRequest) -> DownloadResult:
        wf_id = workflow.info().workflow_id
        started = workflow.time()

        # 1. Idempotency check
        self._stage = "checking_existing"
        self._message = "Checking for existing verified archive..."
        existing = await workflow.execute_activity(
            check_existing_archive,
            CheckExistingInput(
                destination_dir=req.destination_dir,
                archive_name=req.archive_name,
                url=req.url,
                force_redownload=req.force_redownload,
                expected_sha256=req.expected_sha256,
            ),
            start_to_close_timeout=timedelta(minutes=5),
            retry_policy=RetryPolicy(maximum_attempts=3),
        )

        if existing.already_complete and (
            not req.extract_emails or existing.extracted_files > 0
        ):
            self._stage = "completed"
            self._skipped_existing = True
            self._archive_path = existing.archive_path
            self._manifest_path = existing.manifest_path
            self._uncompressed_dir = existing.uncompressed_dir
            self._index_db_path = existing.index_db_path
            self._bytes_size = existing.bytes_size
            self._sha256 = existing.sha256
            self._tar_files = existing.tar_files
            self._extracted_files = existing.extracted_files
            self._mailbox_count = len(existing.mailboxes)
            self._message = "Verified archive & review index already exist on disk; skipped download."
            return DownloadResult(
                workflow_id=wf_id,
                status="completed",
                archive_path=existing.archive_path,
                manifest_path=existing.manifest_path,
                uncompressed_dir=existing.uncompressed_dir,
                index_db_path=existing.index_db_path,
                bytes_size=existing.bytes_size,
                sha256=existing.sha256,
                skipped_existing=True,
                tar_files=existing.tar_files,
                extracted_files=existing.extracted_files,
                mailbox_count=len(existing.mailboxes),
                sample_mailboxes=existing.mailboxes[:15],
                elapsed_seconds=round(workflow.time() - started, 2),
            )

        # 2. Resumable streaming download with heartbeats
        self._stage = "downloading"
        self._message = f"Downloading {req.archive_name}..."
        dl = await workflow.execute_activity(
            download_enron_archive,
            DownloadActivityInput(
                workflow_id=wf_id,
                url=req.url,
                destination_dir=req.destination_dir,
                archive_name=req.archive_name,
                chunk_size_bytes=req.chunk_size_bytes,
                expected_sha256=req.expected_sha256,
                test_mode=req.test_mode,
            ),
            start_to_close_timeout=timedelta(hours=2),
            heartbeat_timeout=timedelta(minutes=2),
            retry_policy=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=1),
                maximum_attempts=10,
                non_retryable_error_types=["ValueError"],
            ),
        )
        self._archive_path = dl.archive_path
        self._bytes_size = dl.bytes_downloaded
        self._sha256 = dl.sha256

        # 3. Unpack uncompressed emails + build FTS5 review index + bronze_manifest.json
        self._stage = "extracting" if req.extract_emails else "verifying_tar"
        self._message = (
            "Unpacking uncompressed emails and building review index..."
            if req.extract_emails
            else "Verifying tar.gz archive and writing bronze manifest..."
        )
        verified = await workflow.execute_activity(
            extract_and_index_emails,
            ExtractAndIndexInput(
                workflow_id=wf_id,
                archive_path=dl.archive_path,
                destination_dir=req.destination_dir,
                url=req.url,
                sha256=dl.sha256,
                bytes_size=dl.bytes_downloaded,
                verify_tar=req.verify_tar,
                extract_emails=req.extract_emails,
                extract_limit=req.extract_limit,
            ),
            start_to_close_timeout=timedelta(hours=1),
            heartbeat_timeout=timedelta(minutes=3),
            retry_policy=RetryPolicy(maximum_attempts=3),
        )

        self._stage = "completed"
        self._manifest_path = verified.manifest_path
        self._uncompressed_dir = verified.uncompressed_dir
        self._index_db_path = verified.index_db_path
        self._tar_files = verified.tar_files
        self._extracted_files = verified.extracted_files
        self._mailbox_count = len(verified.mailboxes)
        self._message = "Download unpacked, verified, and indexed for review."

        return DownloadResult(
            workflow_id=wf_id,
            status="completed",
            archive_path=dl.archive_path,
            manifest_path=verified.manifest_path,
            uncompressed_dir=verified.uncompressed_dir,
            index_db_path=verified.index_db_path,
            bytes_size=dl.bytes_downloaded,
            sha256=dl.sha256,
            skipped_existing=False,
            tar_files=verified.tar_files,
            extracted_files=verified.extracted_files,
            mailbox_count=len(verified.mailboxes),
            sample_mailboxes=verified.mailboxes[:15],
            elapsed_seconds=round(workflow.time() - started, 2),
        )
