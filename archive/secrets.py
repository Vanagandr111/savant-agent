"""Deterministic secret guard for Archive writes (librarian + upsert/file-back).

No LLM: regex-only scanning of candidate Markdown text.  Findings carry only
masked previews, never the secret itself, so logs and audit reports stay safe.
"""

from __future__ import annotations

import re
from typing import Any

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("openai_key", re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b")),
    ("github_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    (
        "credential_assignment",
        re.compile(
            r"(?i)\b(?:password|passwd|pwd|api[_-]?key|apikey|client[_-]?secret|"
            r"access[_-]?token|refresh[_-]?token|private[_-]?key|secret)\b"
            r"\s*[:=]\s*[\"']?([^\s\"'`,;<>]{4,})"
        ),
    ),
)

_REDACTED = "[REDACTED]"


def _mask_match(value: str) -> str:
    clean = value.strip()
    if not clean:
        return _REDACTED
    if len(clean) <= 4:
        return _REDACTED
    return f"{clean[:2]}…{_REDACTED}…{clean[-2:]}"


def find_secrets(text: str) -> list[dict[str, str]]:
    """Return masked findings for every explicit secret pattern in *text*."""
    source = str(text or "")
    findings: list[dict[str, str]] = []
    seen: set[tuple[str, int, int]] = set()
    for kind, pattern in SECRET_PATTERNS:
        for match in pattern.finditer(source):
            span = (kind, match.start(), match.end())
            if span in seen:
                continue
            seen.add(span)
            raw = match.group(0)
            findings.append(
                {
                    "kind": kind,
                    "start": str(match.start()),
                    "end": str(match.end()),
                    "masked": _mask_match(raw),
                }
            )
    findings.sort(key=lambda item: (int(item["start"]), item["kind"]))
    return findings


def mask_secrets(text: str) -> tuple[str, list[dict[str, str]]]:
    """Replace every detected secret span with ``[REDACTED]``."""
    source = str(text or "")
    findings = find_secrets(source)
    if not findings:
        return source, []
    spans = sorted(
        {(int(item["start"]), int(item["end"])) for item in findings},
        reverse=True,
    )
    masked = source
    for start, end in spans:
        masked = masked[:start] + _REDACTED + masked[end:]
    return masked, findings


def guard_secrets(text: str) -> dict[str, Any]:
    """Fail-closed gate used before any note write.

    ``ok`` is False when *text* contains an explicit secret; callers must not
    write the note and should log the blocked action (masked kinds only).
    """
    findings = find_secrets(text)
    if findings:
        return {
            "ok": False,
            "blocked": True,
            "status": "secret_blocked",
            "error": "secret-guard blocked write: possible secret material detected",
            "findings": findings,
            "kinds": sorted({item["kind"] for item in findings}),
        }
    return {"ok": True, "blocked": False, "findings": [], "kinds": []}
