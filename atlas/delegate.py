"""Background Atlas subagent used by the guide's delegate_task action.

Runs a real auxiliary LLM tool loop over the native atlas_* tools, then reports
the mutations between the before/after index snapshots.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Optional

from atlas.vault import AtlasVault

_TOOL_NAMES = (
    "atlas_map",
    "atlas_search",
    "atlas_read",
    "atlas_links",
    "atlas_core_digest",
    "atlas_upsert_note",
    "atlas_file_back",
)
_SYSTEM_SKIP = ("INDEX.md", "LOG.md", "SCHEMA.md")


def _system_note(path: str) -> bool:
    return any(path.endswith("/" + name) or path == name for name in _SYSTEM_SKIP)


def _snapshot(vault: AtlasVault) -> dict[str, tuple[str, str]]:
    vault.index.ensure_current()
    out: dict[str, tuple[str, str]] = {}
    for item in vault.index.all_note_meta():
        path = str(item.get("path") or "")
        if not path or _system_note(path):
            continue
        out[path] = (
            str(item.get("title") or path),
            str(item.get("hash") or item.get("mtime") or item.get("updated") or ""),
        )
    return out


def diff_snapshots(
    before: dict[str, tuple[str, str]], after: dict[str, tuple[str, str]]
) -> dict[str, list[str]]:
    added = sorted(path for path in after if path not in before)
    deleted = sorted(path for path in before if path not in after)
    updated = sorted(
        path for path in after if path in before and before[path] != after[path]
    )
    return {"added": added, "updated": updated, "deleted": deleted}


def _aux_timeout() -> float:
    """The shared atlas aux budget (``atlas.librarian.aux_timeout_seconds``)."""
    from atlas.librarian import aux_timeout

    return aux_timeout()


def _handle_tool(name: str, args: dict[str, Any]) -> str:
    from tools import atlas_tool

    dispatch = {
        "atlas_map": atlas_tool._handle_map,
        "atlas_search": atlas_tool._handle_search,
        "atlas_read": atlas_tool._handle_read,
        "atlas_links": atlas_tool._handle_links,
        "atlas_core_digest": atlas_tool._handle_core_digest,
        "atlas_upsert_note": atlas_tool._handle_upsert,
        "atlas_delete_note": atlas_tool._handle_delete,
        "atlas_file_back": atlas_tool._handle_file_back,
    }
    handler = dispatch.get(name)
    if handler is None:
        return json.dumps({"ok": False, "error": f"unknown atlas tool: {name}"})
    try:
        return str(handler(args, session_id="atlas-guide-delegate"))[:12000]
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


def run_guide_delegate(
    task: str,
    title: str = "",
    *,
    vault: Optional[AtlasVault] = None,
    hermes_home: Optional[str | Path] = None,
    max_steps: int = 18,
) -> dict[str, Any]:
    """Run one background guide subagent and return its report and mutations."""
    from atlas import guide

    instance = vault or AtlasVault(hermes_home=hermes_home)
    instance.init()
    task_text = " ".join(str(task or "").split())[:2000]
    task_title = " ".join(str(title or task_text).split())[:120] or "Фоновая задача Атласа"
    before = _snapshot(instance)
    system_prompt = (
        "You are the Savant Atlas Librarian background subagent. Work autonomously on the user's "
        "task using ONLY the provided native atlas_* tools. Available tools: atlas_map (overview), "
        "atlas_search ({query, core?, mode?, limit?}), atlas_read ({path, start_line?, end_line?}), "
        "atlas_links ({path}), atlas_core_digest ({core, limit?}) — one compact batch call with every "
        "note's metadata, headings, summary and link counts; prefer it for core-wide audits instead of "
        "reading files one by one, atlas_upsert_note ({core, category, slug, title, body, tags?, links?}), "
        "atlas_delete_note ({path, confirmed: true, expected_version?}) for stale or duplicated notes "
        "(moves them to trash, never unlinks), "
        "atlas_file_back ({title, content, core?, category?, links?, tags?}). "
        "Respond with strict JSON only: either {\"tool\": \"atlas_name\", \"args\": {...}} for one "
        "tool call, or {\"final\": \"concise Russian report of what was done and found\"} when done. "
        "Do not invent tools or paths; search/read before editing and never include secrets."
    )
    transcript: list[dict[str, Any]] = []
    final = ""
    steps = 0
    for _ in range(max(1, min(int(max_steps or 18), 32))):
        user_prompt = json.dumps(
            {"task": task_text, "title": task_title, "recent_tool_results": transcript[-6:]},
            ensure_ascii=False,
        )
        raw = guide.call_aux_model(
            system_prompt, user_prompt, max_tokens=1400, timeout=_aux_timeout()
        )
        parsed = guide._parse_json(raw)
        if not isinstance(parsed, dict):
            plain = str(raw or "").strip()
            if plain:
                final = plain
                break
            continue
        tool_name = str(parsed.get("tool") or "").strip()
        if tool_name:
            args = parsed.get("args") if isinstance(parsed.get("args"), dict) else {}
            result = _handle_tool(tool_name, args)
            transcript.append({"tool": tool_name, "ok": '"ok": true' in result.lower(), "result": result[:8500]})
            steps += 1
            continue
        candidate = str(parsed.get("final") or parsed.get("report") or parsed.get("answer") or "").strip()
        if candidate:
            final = candidate
            break
    if not final:
        # Always ask the model for a human-readable synthesis of tool results
        # instead of returning a raw JSON tool dump to the chat.
        try:
            report_raw = guide.call_aux_model(
                "You are the Savant Atlas Librarian. Write a concise Russian report (<=120 words) "
                "summarizing what was found/done from the task and tool results. Do not output JSON.",
                json.dumps(
                    {"task": task_text, "title": task_title, "tool_results": transcript[-4:]},
                    ensure_ascii=False,
                ),
                max_tokens=700,
                timeout=60.0,
            )
            final = str(report_raw or "").strip()
        except Exception:
            final = ""
    if not final:
        if transcript:
            last = transcript[-1]
            final = f"Задача обработана ({last['tool']})."
        else:
            final = "Фоновый субагент не вернул итоговый отчёт."
    try:
        instance.index.sync()
    except Exception:
        pass
    after = _snapshot(instance)
    mutations = diff_snapshots(before, after)
    return {
        "ok": True,
        "task_id": f"guide-{int(time.time())}",
        "title": task_title,
        "report": final[:4000],
        "mutations": mutations,
        "steps": steps,
        "tool_calls": [item["tool"] for item in transcript],
    }


__all__ = ["diff_snapshots", "run_guide_delegate"]
