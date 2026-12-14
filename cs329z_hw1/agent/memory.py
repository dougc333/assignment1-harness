from __future__ import annotations

import json
from pathlib import Path

from cs329z_hw1.cardinal import cardinal_spec
from cs329z_hw1.pipelines.bm25 import build_bm25, search_bm25
from cs329z_hw1.types import AgentConfig, ToolSpec

MEMORY_FILENAME = "memories.json"


def _memory_path(memory_dir: Path | str) -> Path:
    return Path(memory_dir) / MEMORY_FILENAME


def load_facts(memory_dir: Path | str | None) -> list[str]:
    if memory_dir is None:
        return []
    path = _memory_path(memory_dir)
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [str(item) for item in data if isinstance(item, str) and item.strip()]
    except Exception:
        pass
    return []


def save_fact(memory_dir: Path | str, fact: str) -> list[str]:
    facts = load_facts(memory_dir)
    cleaned = fact.strip()
    if cleaned and cleaned not in facts:
        facts.append(cleaned)
    path = _memory_path(memory_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(facts, indent=2, ensure_ascii=False), encoding="utf-8")
    return facts


def load_memory_prompt(memory_dir: Path | str | None, max_facts: int = 30) -> str:
    """Optional block appended to the system prompt at session start."""
    facts = load_facts(memory_dir)
    if not facts:
        return ""
    lines = "\n".join(f"- {f}" for f in facts[-max_facts:])
    return f"\n\nSaved memories from earlier sessions:\n{lines}"


def make_memory_tools(config: AgentConfig) -> list[ToolSpec]:
    # In-memory fallback only if config.memory_dir is None
    ephemeral_facts: list[str] = []

    def remember(fact: str) -> str:
        cleaned = (fact or "").strip()
        if not cleaned:
            return "Nothing to remember (empty fact)."
        if config.memory_dir is not None:
            save_fact(config.memory_dir, cleaned)
        else:
            if cleaned not in ephemeral_facts:
                ephemeral_facts.append(cleaned)
        return f"Remembered: {cleaned}"

    def recall(query: str) -> str:
        facts = load_facts(config.memory_dir) if config.memory_dir is not None else list(ephemeral_facts)
        if not facts:
            return "No memories stored yet."

        index = build_bm25(facts)
        hits = search_bm25(index, query or "", k=min(8, len(facts)))
        if hits:
            matched = [facts[doc_id] for doc_id, _ in hits]
        else:
            # If no keyword overlapped (e.g. a broad query), return recent facts
            matched = facts[-8:]

        return "Recalled memories:\n" + "\n".join(f"- {f}" for f in matched)

    return [
        cardinal_spec(
            "remember",
            "Save a durable fact or user preference (team, role, cost center, formatting preference, etc.) to persistent memory for future sessions.",
            remember,
        ),
        cardinal_spec(
            "recall",
            "Search persistent memory for facts or preferences saved in this or earlier sessions.",
            recall,
        ),
    ]