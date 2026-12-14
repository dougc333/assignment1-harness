from __future__ import annotations

import asyncio
import os

from temporalio.client import Client
from temporalio.worker import Worker

from src.activities import (
    check_existing_archive,
    download_enron_archive,
    extract_and_index_emails,
)
from src.models import DEFAULT_TASK_QUEUE, DEFAULT_TEMPORAL_ADDRESS
from src.workflows import EnronDownloadWorkflow


async def main() -> None:
    address = os.environ.get("TEMPORAL_ADDRESS", DEFAULT_TEMPORAL_ADDRESS)
    task_queue = os.environ.get("TEMPORAL_TASK_QUEUE", DEFAULT_TASK_QUEUE)

    print(f"[worker] Connecting to Temporal at {address} (queue={task_queue})...")
    client = await Client.connect(address)

    worker = Worker(
        client,
        task_queue=task_queue,
        workflows=[EnronDownloadWorkflow],
        activities=[
            check_existing_archive,
            download_enron_archive,
            extract_and_index_emails,
        ],
    )
    print(f"[worker] Listening on task queue '{task_queue}'. Press Ctrl+C to stop.")
    await worker.run()


if __name__ == "__main__":
    asyncio.run(main())
