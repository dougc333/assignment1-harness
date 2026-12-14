from __future__ import annotations

from pathlib import Path

from cs329z_hw1 import sandbox
from cs329z_hw1.cardinal import cardinal_spec
from cs329z_hw1.tokens import count_tokens
from cs329z_hw1.types import AgentConfig, ToolSpec


def _clip_stream(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    if max_chars < 80:
        return text[:max_chars]
    half = (max_chars - 40) // 2
    omitted = len(text) - 2 * half
    return f"{text[:half]}\n... [{omitted} chars omitted] ...\n{text[-half:]}"


def make_terminal_tool(config: AgentConfig) -> ToolSpec:
    output_counter = 0

    def _save_full_output(stdout: str, stderr: str) -> str | None:
        nonlocal output_counter
        try:
            ws = (
                sandbox.make_workspace(config.workspace)
                if config.workspace is not None
                else sandbox.default_workspace()
            )
            output_counter += 1
            rel_name = f".terminal_output_{output_counter}.txt"
            path = Path(ws) / rel_name
            parts = []
            if stdout:
                parts.append(stdout)
            if stderr:
                parts.append(f"\n--- STDERR ---\n{stderr}")
            path.write_text("".join(parts), encoding="utf-8")
            return rel_name
        except Exception:
            return None

    def run_terminal(cmd: str) -> str:
        res = sandbox.run_terminal(
            cmd,
            workspace=config.workspace,
            timeout=config.terminal_timeout,
        )

        # Keep each terminal observation well below context_budget
        max_tokens = min(1000, max(200, config.context_budget // 6))
        max_chars = max_tokens * 4

        header_lines = [f"exit_code: {res.exit_code}"]
        if res.rejected:
            header_lines.insert(0, f"REJECTED: {res.reason}")
        elif res.timed_out:
            header_lines.insert(0, f"TIMED OUT: {res.reason or 'Command timed out and was killed.'}")
        header = "\n".join(header_lines)

        raw_body = f"{header}\nstdout:\n{res.stdout}\nstderr:\n{res.stderr}"

        if count_tokens(raw_body) <= max_tokens:
            shown = raw_body
        else:
            saved_name = _save_full_output(res.stdout, res.stderr)
            total_lines = res.stdout.count("\n") + (1 if res.stdout and not res.stdout.endswith("\n") else 0)
            note = (
                f"[Output truncated ({len(res.stdout)} stdout chars, {total_lines} lines). "
                + (
                    f"Full output saved to {saved_name} in workspace — use grep/head/tail/python3 to inspect.]"
                    if saved_name
                    else "]"
                )
            )
            # Budget remaining chars for stdout (and stderr if present)
            overhead = len(header) + len(note) + 40
            remaining = max(200, max_chars - overhead)
            if res.stderr:
                stderr_budget = min(len(res.stderr), remaining // 3)
                stdout_budget = max(120, remaining - stderr_budget)
            else:
                stderr_budget = 0
                stdout_budget = remaining

            shown_out = _clip_stream(res.stdout, stdout_budget)
            shown_err = _clip_stream(res.stderr, stderr_budget) if res.stderr else ""
            shown = f"{header}\n{note}\nstdout:\n{shown_out}\nstderr:\n{shown_err}"

            # Final hard safety cap
            if count_tokens(shown) > max_tokens:
                shown = shown[:max_chars]

        if res.rejected or res.timed_out or res.exit_code != 0:
            raise RuntimeError(shown)
        return shown

    description = (
        "Run one shell command in the workspace (which contains emails.jsonl and docs/). "
        "Allowed tools include python3 and standard unix text utilities (grep, awk, sed, wc, sort, head, tail, jq, etc.). "
        "Do NOT use here-documents (<<) or command substitution ($(...) or backticks); write multi-line Python with python3 -c '...'."
    )
    return cardinal_spec("run_terminal", description, run_terminal)