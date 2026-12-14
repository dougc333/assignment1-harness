from __future__ import annotations

from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.workflow import ActivityCancellationType

with workflow.unsafe.imports_passed_through():
    from src.activities import (
        check_review_index,
        download_enron_archive,
        extract_and_index_emails,
    )
    from src.models import (
        CheckIndexInput,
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
        self._original_workflow_id: str = ""
        self._original_downloaded_at: str = ""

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
            "original_workflow_id": self._original_workflow_id,
            "original_downloaded_at": self._original_downloaded_at,
        }

    @workflow.run
    async def run(self, req: DownloadRequest) -> DownloadResult:
        wf_id = workflow.info().workflow_id
        started = workflow.time()

        # 1. Download, or reference the original copy if this document is already stored
        self._stage = "downloading"
        self._message = f"Checking {req.archive_name}..."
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
                force_redownload=req.force_redownload,
            ),
            start_to_close_timeout=timedelta(hours=2),
            heartbeat_timeout=timedelta(minutes=2),
            # Report "canceled" only once the activity has actually stopped.
            cancellation_type=ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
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
        self._skipped_existing = dl.reused
        self._original_workflow_id = dl.original_workflow_id
        self._original_downloaded_at = dl.original_downloaded_at

        # 2. Unpack + index, unless that was already done for this exact archive
        verified = await workflow.execute_activity(
            check_review_index,
            CheckIndexInput(
                workflow_id=wf_id,
                destination_dir=req.destination_dir,
                sha256=dl.sha256,
                extract_emails=req.extract_emails,
            ),
            start_to_close_timeout=timedelta(minutes=5),
            retry_policy=RetryPolicy(maximum_attempts=3),
        )
        if not verified.up_to_date:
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
                cancellation_type=ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
                retry_policy=RetryPolicy(maximum_attempts=3),
            )

        self._stage = "completed"
        self._manifest_path = verified.manifest_path
        self._uncompressed_dir = verified.uncompressed_dir
        self._index_db_path = verified.index_db_path
        self._tar_files = verified.tar_files
        self._extracted_files = verified.extracted_files
        self._mailbox_count = len(verified.mailboxes)
        self._message = (
            "Document already downloaded; referenced the original copy."
            if dl.reused
            else "Download unpacked, verified, and indexed for review."
        )

        return DownloadResult(
            workflow_id=wf_id,
            status="completed",
            archive_path=dl.archive_path,
            manifest_path=verified.manifest_path,
            uncompressed_dir=verified.uncompressed_dir,
            index_db_path=verified.index_db_path,
            bytes_size=dl.bytes_downloaded,
            sha256=dl.sha256,
            skipped_existing=dl.reused,
            tar_files=verified.tar_files,
            extracted_files=verified.extracted_files,
            mailbox_count=len(verified.mailboxes),
            sample_mailboxes=verified.mailboxes[:15],
            elapsed_seconds=round(workflow.time() - started, 2),
            original_workflow_id=dl.original_workflow_id,
            original_downloaded_at=dl.original_downloaded_at,
        )
