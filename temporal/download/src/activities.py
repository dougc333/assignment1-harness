from __future__ import annotations

import asyncio
import email
import email.policy
import email.utils
import hashlib
import io
import json
import os
import random
import sqlite3
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx
from temporalio import activity

from src.models import (
    CheckExistingInput,
    CheckExistingResult,
    DownloadActivityInput,
    DownloadActivityResult,
    ExtractAndIndexInput,
    ExtractAndIndexResult,
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _atomic_write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def progress_file_path(destination_dir: str | Path, workflow_id: str) -> Path:
    safe_id = "".join(c if c.isalnum() or c in ("-", "_", ".") else "_" for c in workflow_id)
    return Path(destination_dir) / "runs" / safe_id / "progress.json"


def _write_progress(destination_dir: str | Path, workflow_id: str, **fields) -> dict:
    path = progress_file_path(destination_dir, workflow_id)
    existing: dict = {}
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            existing = {}
    existing.update(fields)
    existing["workflow_id"] = workflow_id
    existing["updated_at"] = _utc_now_iso()
    _atomic_write_json(path, existing)
    return existing


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


@activity.defn
async def check_existing_archive(inp: CheckExistingInput) -> CheckExistingResult:
    bronze_dir = Path(inp.destination_dir) / "bronze"
    archive_path = bronze_dir / inp.archive_name
    manifest_path = bronze_dir / "bronze_manifest.json"
    uncompressed_dir = Path(inp.destination_dir) / "uncompressed"
    index_db_path = Path(inp.destination_dir) / "index" / "enron_review.db"

    if inp.force_redownload or not archive_path.exists() or not manifest_path.exists():
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
            uncompressed_dir=str(uncompressed_dir),
            index_db_path=str(index_db_path),
        )

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
            uncompressed_dir=str(uncompressed_dir),
            index_db_path=str(index_db_path),
        )

    actual_size = archive_path.stat().st_size
    if actual_size <= 0 or manifest.get("bytes_size") != actual_size:
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
        )

    if manifest.get("source_url") != inp.url:
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
        )

    actual_sha = await asyncio.to_thread(_sha256_file, archive_path)
    manifest_sha = manifest.get("sha256", "")
    if not manifest_sha or actual_sha != manifest_sha:
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
        )
    if inp.expected_sha256 and actual_sha.lower() != inp.expected_sha256.lower():
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
        )

    # Also ensure uncompressed index exists if previously extracted
    extracted = int(manifest.get("extracted_files", 0))
    if extracted > 0 and not index_db_path.exists():
        return CheckExistingResult(
            already_complete=False,
            archive_path=str(archive_path),
            manifest_path=str(manifest_path),
        )

    return CheckExistingResult(
        already_complete=True,
        archive_path=str(archive_path),
        manifest_path=str(manifest_path),
        bytes_size=actual_size,
        sha256=actual_sha,
        tar_files=int(manifest.get("tar_files", 0)),
        mailboxes=list(manifest.get("mailboxes", [])),
        extracted_files=extracted,
        uncompressed_dir=str(uncompressed_dir),
        index_db_path=str(index_db_path),
    )


async def _generate_synthetic_enron_tar(
    part_path: Path,
    destination_dir: str,
    workflow_id: str,
) -> tuple[int, str]:
    """Generate a realistic multi-mailbox Enron tar.gz with varied dates, threads, and cross-mailbox traffic."""
    rng = random.Random(42)
    custodians = [
        ("lay-k", "kenneth.lay@enron.com"),
        ("skilling-j", "jeff.skilling@enron.com"),
        ("dasovich-j", "jeff.dasovich@enron.com"),
        ("kaminski-v", "vince.kaminski@enron.com"),
        ("shackleton-s", "sara.shackleton@enron.com"),
        ("allen-p", "phillip.allen@enron.com"),
        ("arnold-j", "john.arnold@enron.com"),
        ("kean-s", "steven.kean@enron.com"),
    ]
    folders = ["inbox", "sent_items", "all_documents", "discussion_threads", "notes_inbox"]
    topics = [
        ("California power crisis update", "Regulatory filings and FERC tariff caps for California power markets need executive review before Friday."),
        ("Q3 gas trading risk limits", "Updated VaR exposure tables for natural gas swaps and West Desk hedging positions are attached."),
        ("ISDA master agreement redlines", "Legal has circulated revised credit collateral language for the counterparty master swap agreement."),
        ("Board briefing deck — broadband unit", "Please review slides 4-9 covering bandwidth valuation assumptions ahead of Tuesday's committee call."),
        ("FERC order compliance memo", "Summary of price mitigation rules effective June 20 and operational impact on Western interconnect schedules."),
        ("Staffing & analyst rotation", "Confirming summer associate placements across Research, Trading Operations, and Government Affairs."),
        ("Pipeline capacity auction results", "El Paso and Transwestern transport bids cleared above forecast; see breakdown by delivery point."),
    ]

    # Distribute dates across 2000-01 to 2001-12 with realistic 2001 spike
    months = [
        (2000, m, 6) for m in range(1, 13)
    ] + [
        (2001, m, 18 if m in (4, 5, 6, 10, 11) else 11) for m in range(1, 13)
    ]

    buf = io.BytesIO()
    total_emails = 0
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        seq = 0
        for year, month, count in months:
            for _ in range(count):
                seq += 1
                mb_idx = rng.randrange(len(custodians))
                mb_name, sender_addr = custodians[mb_idx]
                recip_choices = [addr for i, (_, addr) in enumerate(custodians) if i != mb_idx]
                recips = rng.sample(recip_choices, k=rng.choice([1, 1, 2, 3]))
                folder = rng.choice(folders)
                subject, snippet = rng.choice(topics)
                if rng.random() < 0.35:
                    subject = f"RE: {subject}"
                day = rng.randint(1, 28)
                hour = rng.randint(7, 19)
                minute = rng.randint(0, 59)
                dt = datetime(year, month, day, hour, minute, 0, tzinfo=timezone.utc)
                rfc_date = email.utils.format_datetime(dt)
                body = (
                    f"Message-ID: <enron.{year}{month:02d}.{seq}@enron.com>\r\n"
                    f"Date: {rfc_date}\r\n"
                    f"From: {sender_addr}\r\n"
                    f"To: {', '.join(recips)}\r\n"
                    f"Subject: {subject}\r\n"
                    f"Mime-Version: 1.0\r\n"
                    f"Content-Type: text/plain; charset=us-ascii\r\n"
                    f"X-From: {mb_name}\r\n"
                    f"X-Folder: \\{mb_name}\\{folder}\r\n"
                    f"X-Origin: {mb_name.upper()}\r\n\r\n"
                    f"Team,\r\n\r\n{snippet}\r\n\r\n"
                    f"Reference ID: ENR-{year}-{seq:04d}\r\n"
                    f"Regards,\r\n{mb_name}\r\n"
                ).encode("utf-8")
                info = tarfile.TarInfo(name=f"maildir/{mb_name}/{folder}/{seq}.")
                info.size = len(body)
                tf.addfile(info, io.BytesIO(body))
                total_emails += 1

    raw_bytes = buf.getvalue()
    total_bytes = len(raw_bytes)
    hasher = hashlib.sha256()

    part_path.parent.mkdir(parents=True, exist_ok=True)
    step = max(1, total_bytes // 6)
    downloaded = 0
    started = time.monotonic()

    with part_path.open("wb") as f:
        for offset in range(0, total_bytes, step):
            chunk = raw_bytes[offset : offset + step]
            f.write(chunk)
            hasher.update(chunk)
            downloaded += len(chunk)
            elapsed = max(time.monotonic() - started, 0.001)
            pct = round(100.0 * downloaded / total_bytes, 2)
            speed_mbps = round((downloaded / (1024 * 1024)) / elapsed, 2)
            prog = _write_progress(
                destination_dir,
                workflow_id,
                stage="downloading",
                bytes_downloaded=downloaded,
                total_bytes=total_bytes,
                percent=pct,
                speed_mbps=speed_mbps,
                resumed_from_bytes=0,
                message=f"Test mode: streaming synthetic archive ({total_emails} emails, {pct:.0f}%)",
            )
            activity.heartbeat(prog)
            await asyncio.sleep(0.12)

    return total_bytes, hasher.hexdigest()


@activity.defn
async def download_enron_archive(inp: DownloadActivityInput) -> DownloadActivityResult:
    started = time.monotonic()
    bronze_dir = Path(inp.destination_dir) / "bronze"
    bronze_dir.mkdir(parents=True, exist_ok=True)

    archive_path = bronze_dir / inp.archive_name
    part_path = bronze_dir / f"{inp.archive_name}.part"

    if inp.test_mode:
        total_bytes, sha256 = await _generate_synthetic_enron_tar(
            part_path, inp.destination_dir, inp.workflow_id
        )
        os.replace(part_path, archive_path)
        elapsed = round(time.monotonic() - started, 2)
        _write_progress(
            inp.destination_dir,
            inp.workflow_id,
            stage="downloaded",
            bytes_downloaded=total_bytes,
            total_bytes=total_bytes,
            percent=100.0,
            sha256=sha256,
            archive_path=str(archive_path),
            message="Synthetic Enron archive ready; unpacking uncompressed emails...",
        )
        return DownloadActivityResult(
            archive_path=str(archive_path),
            bytes_downloaded=total_bytes,
            resumed_from_bytes=0,
            sha256=sha256,
            elapsed_seconds=elapsed,
        )

    resumed_from = part_path.stat().st_size if part_path.exists() else 0
    headers: dict[str, str] = {"User-Agent": "enron-temporal-downloader/0.1"}
    if resumed_from > 0:
        headers["Range"] = f"bytes={resumed_from}-"

    _write_progress(
        inp.destination_dir,
        inp.workflow_id,
        stage="downloading",
        bytes_downloaded=resumed_from,
        total_bytes=None,
        percent=0.0,
        speed_mbps=0.0,
        resumed_from_bytes=resumed_from,
        message=(
            f"Resuming download from {resumed_from / (1024 * 1024):.1f} MB..."
            if resumed_from > 0
            else f"Connecting to {inp.url}..."
        ),
    )

    timeout = httpx.Timeout(connect=30.0, read=120.0, write=60.0, pool=30.0)
    async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
        async with client.stream("GET", inp.url, headers=headers) as resp:
            if resp.status_code == 416 and resumed_from > 0:
                sha256 = await asyncio.to_thread(_sha256_file, part_path)
                os.replace(part_path, archive_path)
                elapsed = round(time.monotonic() - started, 2)
                return DownloadActivityResult(
                    archive_path=str(archive_path),
                    bytes_downloaded=resumed_from,
                    resumed_from_bytes=resumed_from,
                    sha256=sha256,
                    elapsed_seconds=elapsed,
                )

            if resp.status_code == 404:
                raise ValueError(f"Archive URL returned 404 Not Found: {inp.url}")
            resp.raise_for_status()

            is_partial = resp.status_code == 206 and resumed_from > 0
            if not is_partial:
                resumed_from = 0

            content_len_hdr = resp.headers.get("Content-Length")
            remaining_bytes = (
                int(content_len_hdr) if content_len_hdr and content_len_hdr.isdigit() else None
            )
            total_bytes = (
                (resumed_from + remaining_bytes) if remaining_bytes is not None else None
            )

            hasher = hashlib.sha256()
            if is_partial and resumed_from > 0:
                def _hash_prefix() -> None:
                    with part_path.open("rb") as existing_f:
                        while block := existing_f.read(1024 * 1024):
                            hasher.update(block)

                await asyncio.to_thread(_hash_prefix)

            downloaded = resumed_from
            session_bytes = 0
            last_report_bytes = downloaded
            last_report_time = time.monotonic()
            file_mode = "ab" if is_partial else "wb"

            with part_path.open(file_mode) as out_f:
                async for chunk in resp.aiter_bytes(chunk_size=inp.chunk_size_bytes):
                    if not chunk:
                        continue
                    out_f.write(chunk)
                    hasher.update(chunk)
                    downloaded += len(chunk)
                    session_bytes += len(chunk)

                    now = time.monotonic()
                    if (downloaded - last_report_bytes) >= 2 * 1024 * 1024 or (
                        now - last_report_time
                    ) >= 1.5:
                        elapsed = max(now - started, 0.001)
                        speed_mbps = round((session_bytes / (1024 * 1024)) / elapsed, 2)
                        pct = (
                            round(100.0 * downloaded / total_bytes, 2)
                            if total_bytes and total_bytes > 0
                            else 0.0
                        )
                        prog = _write_progress(
                            inp.destination_dir,
                            inp.workflow_id,
                            stage="downloading",
                            bytes_downloaded=downloaded,
                            total_bytes=total_bytes,
                            percent=pct,
                            speed_mbps=speed_mbps,
                            resumed_from_bytes=resumed_from,
                            message=(
                                f"Downloaded {downloaded / (1024 * 1024):.1f} MB"
                                + (
                                    f" / {total_bytes / (1024 * 1024):.1f} MB ({pct:.1f}%)"
                                    if total_bytes
                                    else ""
                                )
                                + f" at {speed_mbps:.2f} MB/s"
                            ),
                        )
                        activity.heartbeat(prog)
                        last_report_bytes = downloaded
                        last_report_time = now

    sha256 = hasher.hexdigest()
    if inp.expected_sha256 and sha256.lower() != inp.expected_sha256.lower():
        raise ValueError(f"SHA-256 mismatch: expected {inp.expected_sha256}, got {sha256}")

    os.replace(part_path, archive_path)
    elapsed = round(time.monotonic() - started, 2)
    _write_progress(
        inp.destination_dir,
        inp.workflow_id,
        stage="downloaded",
        bytes_downloaded=downloaded,
        total_bytes=downloaded,
        percent=100.0,
        sha256=sha256,
        archive_path=str(archive_path),
        message=f"Download complete ({downloaded / (1024 * 1024):.1f} MB). Unpacking & indexing...",
    )
    return DownloadActivityResult(
        archive_path=str(archive_path),
        bytes_downloaded=downloaded,
        resumed_from_bytes=resumed_from,
        sha256=sha256,
        elapsed_seconds=elapsed,
    )


def _parse_rfc822_summary(raw_bytes: bytes) -> dict:
    msg = email.message_from_bytes(raw_bytes, policy=email.policy.compat32)
    from_raw = str(msg.get("From") or "").strip()
    to_raw = str(msg.get("To") or "").strip()
    subject = str(msg.get("Subject") or "").strip()
    date_raw = str(msg.get("Date") or "").strip()
    message_id = str(msg.get("Message-ID") or "").strip()

    from_addr = (email.utils.parseaddr(from_raw)[1] or from_raw).lower().strip()
    to_addrs = [
        addr.lower().strip()
        for _, addr in email.utils.getaddresses([to_raw])
        if addr and "@" in addr
    ]

    date_iso = ""
    year_month = ""
    if date_raw:
        try:
            dt = email.utils.parsedate_to_datetime(date_raw)
            if dt is not None:
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                else:
                    dt = dt.astimezone(timezone.utc)
                if 1995 <= dt.year <= 2005:
                    date_iso = dt.isoformat()
                    year_month = f"{dt.year:04d}-{dt.month:02d}"
        except Exception:
            pass

    body = ""
    try:
        payload = msg.get_payload(decode=True)
        if isinstance(payload, bytes):
            body = payload.decode("utf-8", errors="replace")
        else:
            body = str(msg.get_payload() or "")
    except Exception:
        body = raw_bytes.decode("latin-1", errors="replace")

    preview = " ".join(body.split())[:240]
    return {
        "message_id": message_id,
        "from_addr": from_addr,
        "to_addrs": to_addrs,
        "subject": subject,
        "date_raw": date_raw,
        "date_iso": date_iso,
        "year_month": year_month,
        "body_preview": preview,
    }


def _init_review_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = db_path.with_suffix(".db.tmp")
    if tmp_db.exists():
        tmp_db.unlink()
    conn = sqlite3.connect(str(tmp_db))
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.executescript(
        """
        CREATE TABLE emails (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mailbox TEXT NOT NULL,
            folder TEXT NOT NULL,
            rel_path TEXT NOT NULL UNIQUE,
            message_id TEXT,
            from_addr TEXT,
            to_addrs TEXT,
            subject TEXT,
            date_raw TEXT,
            date_iso TEXT,
            year_month TEXT,
            body_preview TEXT,
            byte_size INTEGER NOT NULL,
            review_status TEXT DEFAULT 'unreviewed',
            review_note TEXT DEFAULT ''
        );
        CREATE TABLE edges (
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            weight INTEGER NOT NULL,
            PRIMARY KEY (source, target)
        );
        CREATE INDEX idx_emails_mailbox ON emails(mailbox);
        CREATE INDEX idx_emails_folder ON emails(folder);
        CREATE INDEX idx_emails_ym ON emails(year_month);
        CREATE INDEX idx_emails_from ON emails(from_addr);
        CREATE VIRTUAL TABLE emails_fts USING fts5(
            subject, body_preview, from_addr, to_addrs, mailbox,
            content='emails', content_rowid='id'
        );
        """
    )
    return conn


def _extract_and_index_sync(
    archive_path: Path,
    uncompressed_dir: Path,
    db_path: Path,
    extract_emails: bool,
    extract_limit: int,
    progress_cb,
) -> tuple[int, int, list[str]]:
    file_count = 0
    extracted_count = 0
    mailboxes: set[str] = set()
    edge_counts: dict[tuple[str, str], int] = {}

    conn: sqlite3.Connection | None = None
    tmp_db = db_path.with_suffix(".db.tmp")
    batch: list[tuple] = []

    if extract_emails:
        uncompressed_dir.mkdir(parents=True, exist_ok=True)
        conn = _init_review_db(db_path)

    base_resolved = uncompressed_dir.resolve()

    with tarfile.open(archive_path, mode="r|gz") as tf:
        for member in tf:
            if not member.isfile():
                continue
            file_count += 1
            parts = [p for p in member.name.split("/") if p and p not in (".", "..")]
            if not parts:
                continue

            if len(parts) >= 3 and parts[0] == "maildir":
                mailbox = parts[1]
                folder = parts[2]
            elif len(parts) >= 2:
                mailbox = parts[0]
                folder = parts[1]
            else:
                mailbox = parts[0]
                folder = "root"
            mailboxes.add(mailbox)

            should_extract = extract_emails and (
                extract_limit <= 0 or extracted_count < extract_limit
            )
            if should_extract and conn is not None:
                fobj = tf.extractfile(member)
                if fobj is not None:
                    raw_bytes = fobj.read()
                    rel_path = "/".join(parts)
                    out_path = (uncompressed_dir / rel_path).resolve()
                    # Guard against zip-slip / path traversal
                    if str(out_path).startswith(str(base_resolved)):
                        out_path.parent.mkdir(parents=True, exist_ok=True)
                        out_path.write_bytes(raw_bytes)
                        parsed = _parse_rfc822_summary(raw_bytes)
                        batch.append(
                            (
                                mailbox,
                                folder,
                                rel_path,
                                parsed["message_id"],
                                parsed["from_addr"],
                                ", ".join(parsed["to_addrs"][:10]),
                                parsed["subject"],
                                parsed["date_raw"],
                                parsed["date_iso"],
                                parsed["year_month"],
                                parsed["body_preview"],
                                len(raw_bytes),
                            )
                        )
                        src = parsed["from_addr"]
                        if src:
                            for tgt in parsed["to_addrs"][:5]:
                                if tgt and tgt != src:
                                    key = (src, tgt)
                                    edge_counts[key] = edge_counts.get(key, 0) + 1
                        extracted_count += 1

                        if len(batch) >= 1000:
                            conn.executemany(
                                """INSERT OR IGNORE INTO emails
                                (mailbox, folder, rel_path, message_id, from_addr, to_addrs,
                                 subject, date_raw, date_iso, year_month, body_preview, byte_size)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                                batch,
                            )
                            batch.clear()

            if file_count % 2000 == 0:
                progress_cb(file_count, extracted_count, len(mailboxes))

    if conn is not None:
        if batch:
            conn.executemany(
                """INSERT OR IGNORE INTO emails
                (mailbox, folder, rel_path, message_id, from_addr, to_addrs,
                 subject, date_raw, date_iso, year_month, body_preview, byte_size)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                batch,
            )
            batch.clear()
        if edge_counts:
            conn.executemany(
                "INSERT INTO edges (source, target, weight) VALUES (?, ?, ?)",
                [(s, t, w) for (s, t), w in edge_counts.items()],
            )
        conn.execute("INSERT INTO emails_fts(emails_fts) VALUES('rebuild')")
        conn.commit()
        conn.close()
        os.replace(tmp_db, db_path)

    return file_count, extracted_count, sorted(mailboxes)


@activity.defn
async def extract_and_index_emails(inp: ExtractAndIndexInput) -> ExtractAndIndexResult:
    archive_path = Path(inp.archive_path)
    manifest_path = Path(inp.destination_dir) / "bronze" / "bronze_manifest.json"
    uncompressed_dir = Path(inp.destination_dir) / "uncompressed"
    index_db_path = Path(inp.destination_dir) / "index" / "enron_review.db"

    tar_files = 0
    extracted_files = 0
    mailboxes: list[str] = []

    if inp.verify_tar or inp.extract_emails:
        _write_progress(
            inp.destination_dir,
            inp.workflow_id,
            stage="extracting" if inp.extract_emails else "verifying_tar",
            message=(
                "Unpacking uncompressed emails to enron/data/uncompressed and building review index..."
                if inp.extract_emails
                else "Streaming tar.gz headers to verify archive integrity..."
            ),
        )

        loop = asyncio.get_running_loop()

        def _on_progress(count: int, ext_count: int, mb_count: int) -> None:
            prog = _write_progress(
                inp.destination_dir,
                inp.workflow_id,
                stage="extracting" if inp.extract_emails else "verifying_tar",
                tar_files=count,
                extracted_files=ext_count,
                mailbox_count=mb_count,
                message=(
                    f"Unpacked {ext_count:,} / scanned {count:,} emails across {mb_count} mailboxes..."
                    if inp.extract_emails
                    else f"Verified {count:,} email files across {mb_count} mailboxes..."
                ),
            )
            loop.call_soon_threadsafe(activity.heartbeat, prog)

        tar_files, extracted_files, mailboxes = await asyncio.to_thread(
            _extract_and_index_sync,
            archive_path,
            uncompressed_dir,
            index_db_path,
            inp.extract_emails,
            inp.extract_limit,
            _on_progress,
        )

    manifest = {
        "source_url": inp.url,
        "archive_path": str(archive_path),
        "uncompressed_dir": str(uncompressed_dir),
        "index_db_path": str(index_db_path),
        "bytes_size": inp.bytes_size,
        "sha256": inp.sha256,
        "verified_tar": inp.verify_tar,
        "tar_files": tar_files,
        "extracted_files": extracted_files,
        "mailbox_count": len(mailboxes),
        "mailboxes": mailboxes,
        "workflow_id": inp.workflow_id,
        "completed_at": _utc_now_iso(),
    }
    _atomic_write_json(manifest_path, manifest)

    _write_progress(
        inp.destination_dir,
        inp.workflow_id,
        stage="completed",
        bytes_downloaded=inp.bytes_size,
        total_bytes=inp.bytes_size,
        percent=100.0,
        sha256=inp.sha256,
        tar_files=tar_files,
        extracted_files=extracted_files,
        mailbox_count=len(mailboxes),
        sample_mailboxes=mailboxes[:15],
        archive_path=str(archive_path),
        manifest_path=str(manifest_path),
        uncompressed_dir=str(uncompressed_dir),
        index_db_path=str(index_db_path),
        message=(
            f"Unpacked {extracted_files:,} emails ({tar_files:,} in tar) across {len(mailboxes)} mailboxes."
            if inp.extract_emails
            else f"Verified {tar_files:,} files across {len(mailboxes)} mailboxes."
        ),
    )

    return ExtractAndIndexResult(
        manifest_path=str(manifest_path),
        uncompressed_dir=str(uncompressed_dir),
        index_db_path=str(index_db_path),
        tar_files=tar_files,
        extracted_files=extracted_files,
        mailboxes=mailboxes,
        verified_tar=inp.verify_tar,
    )
