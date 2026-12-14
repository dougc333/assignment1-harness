from __future__ import annotations

from dataclasses import asdict, dataclass, field
from pathlib import Path

DEFAULT_ENRON_URL = "https://www.cs.cmu.edu/~enron/enron_mail_20150507.tar.gz"
DEFAULT_ARCHIVE_NAME = "enron_mail_20150507.tar.gz"
DEFAULT_TASK_QUEUE = "tq-enron-download"
DEFAULT_TEMPORAL_ADDRESS = "localhost:7233"
DEFAULT_DESTINATION_DIR = str(
    Path(__file__).resolve().parents[3] / "enron" / "data"
)


@dataclass
class DownloadRequest:
    url: str = DEFAULT_ENRON_URL
    destination_dir: str = DEFAULT_DESTINATION_DIR
    archive_name: str = DEFAULT_ARCHIVE_NAME
    force_redownload: bool = False
    verify_tar: bool = True
    extract_emails: bool = True
    extract_limit: int = 0  # 0 = extract ALL uncompressed emails; >0 caps extracted files
    expected_sha256: str | None = None
    chunk_size_bytes: int = 1024 * 1024  # 1 MiB streaming chunks
    test_mode: bool = False  # If True, generate a synthetic multi-mailbox Enron tar.gz locally


@dataclass
class CheckIndexInput:
    workflow_id: str
    destination_dir: str
    sha256: str
    extract_emails: bool = True


@dataclass
class CheckIndexResult:
    up_to_date: bool
    manifest_path: str
    uncompressed_dir: str
    index_db_path: str
    tar_files: int = 0
    mailboxes: list[str] = field(default_factory=list)
    extracted_files: int = 0


@dataclass
class DownloadActivityInput:
    workflow_id: str
    url: str
    destination_dir: str
    archive_name: str
    chunk_size_bytes: int = 1024 * 1024
    expected_sha256: str | None = None
    test_mode: bool = False
    force_redownload: bool = False


@dataclass
class DownloadActivityResult:
    archive_path: str
    bytes_downloaded: int
    resumed_from_bytes: int
    sha256: str
    elapsed_seconds: float
    # True when this run made no new copy and points at an earlier download.
    reused: bool = False
    original_workflow_id: str = ""
    original_downloaded_at: str = ""


@dataclass
class ExtractAndIndexInput:
    workflow_id: str
    archive_path: str
    destination_dir: str
    url: str
    sha256: str
    bytes_size: int
    verify_tar: bool = True
    extract_emails: bool = True
    extract_limit: int = 0


@dataclass
class ExtractAndIndexResult:
    manifest_path: str
    uncompressed_dir: str
    index_db_path: str
    tar_files: int
    extracted_files: int
    mailboxes: list[str]
    verified_tar: bool


@dataclass
class DownloadResult:
    workflow_id: str
    status: str
    archive_path: str
    manifest_path: str
    uncompressed_dir: str
    index_db_path: str
    bytes_size: int
    sha256: str
    skipped_existing: bool
    tar_files: int
    extracted_files: int
    mailbox_count: int
    sample_mailboxes: list[str]
    elapsed_seconds: float
    original_workflow_id: str = ""
    original_downloaded_at: str = ""

    def to_dict(self) -> dict:
        return asdict(self)
