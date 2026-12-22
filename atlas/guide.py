"""Interactive Atlas guide: deterministic search plus one cheap aux-model call.

The guide never writes to the main chat history or creates sessions in
state.db. It returns a short answer, an optional camera focus and clickable
references for the Atlas UI.
"""

from __future__ import annotations

import json
import re
from typing import Any, Callable, Optional

from atlas.vault import AtlasVault, core_of_path


class GuideError(RuntimeError):
    """The guide must answer through the real auxiliary model, never a stub."""


_CONVERSATIONAL_RE = re.compile(
    r"^\s*(привет|здравствуй|здравствуйте|хай|добрый|hi|hello|hey)\b"
    r"|как ты работаешь|чем (ты )?можешь помочь|что умеешь|кто ты|расскажи о себе"
    r"|какие (тут|здесь|есть) команды|что такое атлас знаний|\bhelp\b|помощь",
    re.IGNORECASE,
)


def is_conversational_query(query: str) -> bool:
    text = str(query or "").strip()
    if not text:
        return False
    return bool(_CONVERSATIONAL_RE.search(text))


def call_aux_model(system_prompt: str, user_prompt: str, **kwargs: Any) -> str:
    from atlas import librarian

    kwargs.setdefault("task", "atlas_librarian")
    return librarian.call_aux_model(system_prompt, user_prompt, **kwargs)


def _cores(vault: AtlasVault) -> list[dict[str, Any]]:
    registry = vault.registry_rows()
    stats = vault.index.core_stats()
    slugs = sorted(set(registry) | set(stats))
    result: list[dict[str, Any]] = []
    for slug in slugs:
        row = registry.get(slug, {})
        result.append(
            {
                "slug": slug,
                "name": str(row.get("name") or ("Main core" if slug == "_core" else slug)),
                "notes": int((stats.get(slug) or {}).get("notes") or row.get("notes") or 0),
            }
        )
    if not any(item["slug"] == "_core" for item in result):
        result.insert(0, {"slug": "_core", "name": "Main core", "notes": int((stats.get("_core") or {}).get("notes") or 0)})
    return result


def _title_matches(meta: list[dict[str, Any]], query: str, limit: int = 8) -> list[dict[str, Any]]:
    tokens = [token for token in re.findall(r"[a-zA-Zа-яА-ЯёЁ0-9]+", query.lower()) if len(token) >= 2]
    if not tokens:
        return []
    scored: list[tuple[float, dict[str, Any]]] = []
    for item in meta:
        if str(item.get("type") or "") in {"index", "log", "schema"}:
            continue
        title = str(item.get("title") or "").lower()
        path = str(item.get("path") or "").lower()
        score = 0.0
        for token in tokens:
            if token in title:
                score += 3.0
            elif token in path:
                score += 1.0
        if score > 0:
            scored.append((score, item))
    scored.sort(key=lambda pair: (-pair[0], str(pair[1].get("path") or "")))
    return [item for _, item in scored[:limit]]


def _search(vault: AtlasVault, query: str, active_core: Optional[str]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    from atlas.index import expand_search_query

    cores = _cores(vault)
    meta = vault.index.all_note_meta()
    try:
        fts = vault.index.search_hybrid(query, active_core=active_core, limit=8)
    except Exception:
        fts = []
    title_hits = _title_matches(meta, expand_search_query(query), limit=8)
    seen: set[str] = set()
    merged: list[dict[str, Any]] = []
    for item in [*fts, *title_hits]:
        path = str(item.get("path") or "")
        if not path or path in seen:
            continue
        seen.add(path)
        merged.append(item)
        if len(merged) >= 10:
            break
    return merged, cores


def _find_core(query: str, cores: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    lowered = query.lower()
    best: Optional[tuple[int, dict[str, Any]]] = None
    for core in cores:
        names = {str(core["slug"]).lower(), str(core["name"]).lower()}
        for name in names:
            if not name:
                continue
            if name in lowered:
                score = len(name) + (10 if any(word in lowered for word in ("ядро", "core", "систем", "покажи", "открой")) else 0)
                if best is None or score > best[0]:
                    best = (score, core)
    return best[1] if best else None


def _navigation_focus(
    vault: AtlasVault,
    query: str,
    hits: list[dict[str, Any]],
    cores: list[dict[str, Any]],
    meta_by_path: dict[str, dict[str, Any]],
) -> Optional[dict[str, Any]]:
    lowered = query.lower().strip()
    navigational = any(
        word in lowered
        for word in ("покажи", "открой", "перейди", "найди", "где ", "show", "open", "find", "go to")
    )
    core = _find_core(query, cores)
    if core and any(word in lowered for word in ("ядро", "core", "систем", "покажи", "открой", "покажи")):
        return {"type": "core", "path": "", "core": core["slug"]}
    if navigational and hits:
        top = hits[0]
        path = str(top.get("path") or "")
        if path in meta_by_path:
            # Prefer a title match for "где заметка про X" / "покажи X".
            title_hits = _title_matches(list(meta_by_path.values()), query, limit=1)
            chosen = title_hits[0] if title_hits else meta_by_path[path]
            return {"type": "node", "path": str(chosen["path"]), "core": str(chosen.get("core") or core_of_path(str(chosen["path"])))}
    return None


def _sanitize_focus(
    raw: Any,
    meta_by_path: dict[str, dict[str, Any]],
    title_to_path: dict[str, str],
    cores: list[dict[str, Any]],
    core_lookup: dict[str, str],
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {"type": "none", "path": "", "core": ""}
    focus_type = str(raw.get("type") or "none").strip().lower()
    if focus_type not in {"node", "core", "none"}:
        focus_type = "none"
    path = str(raw.get("path") or "").strip().replace("\\", "/").lstrip("/")
    core = str(raw.get("core") or "").strip()
    if path and path not in meta_by_path:
        path = title_to_path.get(path.lower(), "")
    if path in meta_by_path:
        return {"type": "node", "path": path, "core": str(meta_by_path[path].get("core") or core_of_path(path))}
    resolved_core = core_lookup.get(core.lower()) if core else None
    if focus_type == "core" and resolved_core:
        return {"type": "core", "path": "", "core": resolved_core}
    if core and resolved_core:
        return {"type": "core", "path": "", "core": resolved_core}
    return {"type": "none", "path": "", "core": ""}


def _parse_json(text: str) -> Any:
    raw = str(text or "").strip()
    if not raw:
        return None
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        return json.loads(raw)
    except ValueError:
        match = re.search(r"\{.*\}", raw, re.DOTALL)
        if match:
            try:
                return json.loads(match.group(0))
            except ValueError:
                return None
    return None


def _resolve_path(
    raw: Any,
    meta_by_path: dict[str, dict[str, Any]],
    title_to_path: dict[str, str],
) -> str:
    path = str(raw or "").strip().replace("\\", "/").lstrip("/")
    if not path:
        return ""
    if path not in meta_by_path:
        path = title_to_path.get(path.lower(), "") or title_to_path.get(path.removesuffix(".md").lower(), "")
    return path if path in meta_by_path else ""


def _resolve_core(raw: Any, cores: list[dict[str, Any]], core_lookup: dict[str, str]) -> str:
    value = str(raw or "").strip().lower()
    if value in core_lookup:
        return core_lookup[value]
    for core in cores:
        if value in {str(core["slug"]).lower(), str(core["name"]).lower()}:
            return str(core["slug"])
    return ""


def _is_heavy_task(query: str) -> bool:
    lowered = str(query or "").lower()
    patterns = (
        r"перебер", r"массов", r"десятк", r"проанализируй\s+все", r"проанализируй\s+десят",
        r"обнови\s+теги\s+(у|во)\s+всех", r"проставь\s+связи", r"поставь\s+связи",
        r"пройдись\s+по\s+всем", r"обработай\s+все", r"переведи\s+все",
    )
    return any(re.search(pattern, lowered) for pattern in patterns)


def _apply_actions(
    vault: AtlasVault,
    actions: list[Any],
    *,
    meta_by_path: dict[str, dict[str, Any]],
    title_to_path: dict[str, str],
    cores: list[dict[str, Any]],
    core_lookup: dict[str, str],
    initial_focus: dict[str, Any],
    profile: Optional[str] = None,
) -> tuple[list[dict[str, Any]], dict[str, list[str]], list[dict[str, Any]], dict[str, Any]]:
    """Execute guide UI/CRUD/delegate actions safely; returns (ui_actions, mutations, delegated, focus)."""
    from atlas import librarian, ops
    from atlas.ops import AtlasError

    ui_actions: list[dict[str, Any]] = []
    mutations: dict[str, list[str]] = {"added": [], "updated": [], "deleted": []}
    delegated: list[dict[str, Any]] = []
    focus = dict(initial_focus)

    def mark_focus_node(path: str) -> None:
        nonlocal focus
        if path in meta_by_path:
            focus = {"type": "node", "path": path, "core": str(meta_by_path[path].get("core") or core_of_path(path))}

    for raw in actions[:12]:
        if not isinstance(raw, dict):
            continue
        kind = str(raw.get("type") or "").strip().lower()
        if kind == "focus_node":
            path = _resolve_path(raw.get("path"), meta_by_path, title_to_path)
            if path:
                ui_actions.append({"type": "focus_node", "path": path, "core": str(meta_by_path[path].get("core") or core_of_path(path))})
                mark_focus_node(path)
        elif kind == "focus_core":
            slug = _resolve_core(raw.get("core"), cores, core_lookup)
            if slug:
                ui_actions.append({"type": "focus_core", "core": slug})
                focus = {"type": "core", "path": "", "core": slug}
        elif kind in {"open_card", "open_tab"}:
            path = _resolve_path(raw.get("path"), meta_by_path, title_to_path)
            if path:
                ui_actions.append({"type": kind, "path": path, "core": str(meta_by_path[path].get("core") or core_of_path(path))})
                mark_focus_node(path)
        elif kind == "create_note":
            try:
                created = ops.create_note(
                    vault,
                    core=str(raw.get("core") or "_core"),
                    category=str(raw.get("category") or "concepts"),
                    slug=str(raw.get("slug") or "guide-note"),
                    title=str(raw.get("title") or "Guide note"),
                    body=str(raw.get("body") or ""),
                    tags=raw.get("tags"),
                    links=raw.get("links"),
                    reviewed=False,
                    source="agent",
                )
                rel = str(created.get("path") or "")
                if rel:
                    mutations["added"].append(rel)
                    meta_by_path[rel] = {"path": rel, "title": str(raw.get("title") or rel), "core": str(raw.get("core") or "_core")}
                    title_to_path[str(raw.get("title") or rel).lower()] = rel
            except (AtlasError, ValueError):
                continue
        elif kind == "update_note":
            path = _resolve_path(raw.get("path"), meta_by_path, title_to_path)
            if not path:
                continue
            try:
                current = ops.get_note(vault, path)
                if raw.get("content") is not None:
                    content = str(raw.get("content") or "")
                else:
                    addition = str(raw.get("append") or raw.get("body") or "").strip()
                    if not addition:
                        continue
                    content = str(current.get("content") or "").rstrip() + "\n\n" + addition
                ops.save_note(vault, path, content, str(current.get("version") or ""), source="agent")
                mutations["updated"].append(path)
            except (AtlasError, ValueError):
                continue
        elif kind == "move_note":
            path = _resolve_path(raw.get("path"), meta_by_path, title_to_path)
            new_path = str(raw.get("new_path") or "").strip().replace("\\", "/").lstrip("/")
            if not path or not new_path:
                continue
            if not new_path.endswith(".md"):
                new_path += ".md"
            try:
                current = ops.get_note(vault, path)
                moved = ops.move_note(
                    vault, path, new_path, str(current.get("version") or ""), rewrite_links=True, source="agent"
                )
                rel = str(moved.get("path") or new_path)
                mutations["deleted"].append(path)
                mutations["added"].append(rel)
                meta = meta_by_path.pop(path, {})
                meta_by_path[rel] = {**meta, "path": rel}
                mark_focus_node(rel)
            except (AtlasError, ValueError):
                continue
        elif kind == "delete_note":
            path = _resolve_path(raw.get("path"), meta_by_path, title_to_path)
            if not path:
                continue
            try:
                current = ops.get_note(vault, path)
                ops.delete_note(vault, path, confirmed=True, expected_version=str(current.get("version") or ""), source="agent")
                mutations["deleted"].append(path)
                meta_by_path.pop(path, None)
            except (AtlasError, ValueError):
                continue
        elif kind == "delegate_task":
            task = str(raw.get("task") or raw.get("instruction") or "").strip()
            title = str(raw.get("title") or raw.get("name") or task[:60] or "Фоновая задача").strip()
            if not task:
                continue
            try:
                runner = librarian.get_runner()
                job = runner.submit(
                    "delegate",
                    params={"title": title, "task": task},
                    profile=profile,
                )
                if job.get("ok") and job.get("job_id"):
                    delegated.append({"job_id": str(job["job_id"]), "title": title, "status": str(job.get("status") or "queued")})
            except Exception:
                continue
    return ui_actions, mutations, delegated, focus


def guide_answer(
    vault: AtlasVault,
    query: str,
    *,
    history: Optional[list[dict[str, Any]]] = None,
    active_core: Optional[str] = None,
    active_path: Optional[str] = None,
    aux_call: Optional[Callable[..., str]] = None,
    profile: Optional[str] = None,
) -> dict[str, Any]:
    text = " ".join(str(query or "").split())[:1000]
    if not text:
        return {
            "ok": True,
            "query": "",
            "answer": "Спросите о заметках, ядрах или связях Атласа.",
            "focus": {"type": "none", "path": "", "core": ""},
            "highlights": [],
            "references": [],
        }
    vault.index.ensure_current()
    from atlas.aux_route import describe_atlas_aux_route
    from atlas.index import expand_search_query

    conversational = is_conversational_query(text)
    hits: list[dict[str, Any]] = []
    nav_focus: Optional[dict[str, Any]] = None
    if not conversational:
        hits, _ = _search(vault, text, active_core)
    cores = _cores(vault)
    all_meta = vault.index.all_note_meta()
    meta_by_path = {str(item["path"]): item for item in all_meta}
    title_to_path = {str(item.get("title") or "").lower(): str(item["path"]) for item in all_meta if item.get("title")}
    core_lookup = {str(core["slug"]).lower(): str(core["slug"]) for core in cores}
    core_lookup.update({str(core["name"]).lower(): str(core["slug"]) for core in cores})
    if not conversational:
        nav_focus = _navigation_focus(vault, text, hits, cores, meta_by_path)
    concise_history = []
    for item in (history or [])[-6:]:
        if isinstance(item, dict) and item.get("content"):
            concise_history.append({"role": str(item.get("role") or "user"), "content": str(item.get("content"))[:800]})

    context_hits = [
        {
            "path": str(item.get("path") or ""),
            "title": str(item.get("title") or ""),
            "core": str(item.get("core") or ""),
            "snippet": str(item.get("snippet") or "")[:300],
        }
        for item in hits
    ]
    expanded_query = expand_search_query(text)
    from atlas import ops as atlas_ops

    note_count = int(atlas_ops.graph_stats(vault).get("notes") or 0)
    system_prompt = (
        "You are the Savant Atlas Librarian and AI guide inside the knowledge Atlas, an active agent over the local Atlas. "
        "Mode 'conversation' means the user greets you or asks about your capabilities, the Atlas itself or its commands: "
        "answer naturally and concisely in the user's language using the core registry, note count and command list; "
        "do NOT force note search, do NOT invent note cards, return focus type 'none', actions [], empty highlights/references. "
        "Mode 'search' means the user asks a knowledge or navigation question: use the provided Atlas search hits as evidence, "
        "synthesize a clear answer in the user's language, cite relevant note titles, and emit actions for the UI. "
        "Use the recent history for follow-up questions. Never mention hidden context or raw prompt internals. "
        "Return ONLY strict JSON: "
        "{\"answer\": string, \"focus\": {\"type\": \"node\"|\"core\"|\"none\", \"path\": string, \"core\": string}, "
        "\"actions\": [action objects], \"highlights\": [path strings], \"references\": [{\"path\": string, \"title\": string, \"core\": string}]}. "
        "Allowed UI actions: {\"type\":\"focus_node\",\"path\":\"...\"}, {\"type\":\"focus_core\",\"core\":\"...\"}, "
        "{\"type\":\"open_card\",\"path\":\"...\"}, {\"type\":\"open_tab\",\"path\":\"...\"}. "
        "CRUD actions are executed by the backend only when the user explicitly asks to create/edit/rename/delete a note: "
        "{\"type\":\"create_note\",\"core\":...,\"category\":\"concepts|entities|decisions|gotchas|patterns\",\"slug\":...,\"title\":...,\"body\":...,\"tags\":[],\"links\":[]}, "
        "{\"type\":\"update_note\",\"path\":...,\"mode\":\"append|replace\",\"content\":...}, "
        "{\"type\":\"move_note\",\"path\":...,\"new_path\":...}, {\"type\":\"delete_note\",\"path\":...}. "
        "When the user asks for a global/mass task over many notes or docs (analyze all, retag, bulk relink), emit "
        "{\"type\":\"delegate_task\",\"title\":\"short task title\",\"task\":\"full instructions\"} and confirm it was queued. "
        "If the user says 'открой' a note, use open_tab (full note tab); if 'покажи карточку', use open_card. "
        "All paths must come from the hits, active_path or a title mentioned by the user (or be empty)."
    )
    user_prompt = json.dumps(
        {
            "mode": "conversation" if conversational else "search",
            "query": text,
            "expanded_query": expanded_query,
            "history": concise_history,
            "active_core": active_core or "",
            "active_path": active_path or "",
            "cores": cores,
            "note_count": note_count,
            "commands": [
                "/atlas scan — сканировать проект",
                "/atlas ingest — компиляция новых знаний",
                "/atlas lint — ревизия графа",
                "/atlas evolve — самосовершенствование и self-heal",
                "/atlas pending — предложения правок",
                "/atlas status — состояние базы и задачи Библиотекаря",
            ],
            "hits": context_hits,
            "suggested_focus": nav_focus,
        },
        ensure_ascii=False,
    )
    try:
        from atlas.librarian import aux_timeout

        budget = aux_timeout()
        if aux_call is None:
            raw = call_aux_model(system_prompt, user_prompt, max_tokens=1800, timeout=budget)
        else:
            raw = aux_call(system_prompt, user_prompt, max_tokens=1800, timeout=budget)
    except Exception as exc:
        raise GuideError(f"ИИ-гид не смог получить ответ модели: {exc}") from exc
    parsed = _parse_json(raw)
    if not isinstance(parsed, dict):
        raise GuideError("ИИ-гид получил некорректный ответ модели (ожидался JSON)")
    answer = str(parsed.get("answer") or "").strip()
    if not answer:
        raise GuideError("ИИ-гид получил пустой ответ модели")
    focus = _sanitize_focus(parsed.get("focus"), meta_by_path, title_to_path, cores, core_lookup)
    raw_actions = parsed.get("actions") if isinstance(parsed.get("actions"), list) else []
    if conversational:
        raw_actions = []
    ui_actions, mutations, delegated, focus = _apply_actions(
        vault,
        raw_actions,
        meta_by_path=meta_by_path,
        title_to_path=title_to_path,
        cores=cores,
        core_lookup=core_lookup,
        initial_focus=focus,
        profile=profile,
    )
    lowered_query = text.lower()
    has_navigation_action = any(
        action.get("type") in {"focus_node", "focus_core", "open_card", "open_tab"}
        for action in ui_actions
    )
    if not conversational and nav_focus:
        has_open_card = any(action.get("type") == "open_card" for action in ui_actions)
        has_open_tab = any(action.get("type") == "open_tab" for action in ui_actions)
        extra: list[dict[str, Any]] = []
        if "карточк" in lowered_query and nav_focus.get("type") == "node" and nav_focus.get("path") and not has_open_card:
            # Explicit card request wins even if the model only emitted focus_node.
            extra.append({"type": "open_card", "path": nav_focus["path"]})
        elif "откр" in lowered_query and nav_focus.get("type") == "node" and nav_focus.get("path") and not has_open_tab:
            extra.append({"type": "open_tab", "path": nav_focus["path"]})
        elif not has_navigation_action:
            if "откр" in lowered_query:
                if nav_focus.get("type") == "core" and nav_focus.get("core"):
                    extra.append({"type": "focus_core", "core": nav_focus["core"]})
            elif "покаж" in lowered_query:
                if nav_focus.get("type") == "node" and nav_focus.get("path"):
                    extra.append({"type": "focus_node", "path": nav_focus["path"]})
                elif nav_focus.get("type") == "core" and nav_focus.get("core"):
                    extra.append({"type": "focus_core", "core": nav_focus["core"]})
        if extra:
            extra_ui, extra_mut, extra_del, focus = _apply_actions(
                vault,
                extra,
                meta_by_path=meta_by_path,
                title_to_path=title_to_path,
                cores=cores,
                core_lookup=core_lookup,
                initial_focus=focus,
                profile=profile,
            )
            ui_actions.extend(extra_ui)
            for key in mutations:
                mutations[key].extend(extra_mut[key])
            delegated.extend(extra_del)
    if not conversational and not delegated and _is_heavy_task(text):
        heavy_ui, heavy_mut, heavy_del, focus = _apply_actions(
            vault,
            [{"type": "delegate_task", "title": text[:60], "task": text}],
            meta_by_path=meta_by_path,
            title_to_path=title_to_path,
            cores=cores,
            core_lookup=core_lookup,
            initial_focus=focus,
            profile=profile,
        )
        ui_actions.extend(heavy_ui)
        for key in mutations:
            mutations[key].extend(heavy_mut[key])
        delegated.extend(heavy_del)
    if conversational:
        focus = {"type": "none", "path": "", "core": ""}
    elif focus["type"] == "none" and nav_focus:
        focus = nav_focus
    if delegated:
        first = delegated[0]
        if f"#{first['job_id']}" not in answer:
            answer = (
                f"{answer}\n\nЗапустил фоновую задачу для Библиотекаря (#{first['job_id']}): "
                f"{first['title']}. Можешь продолжать общаться — сообщу, когда закончит."
            )
    highlight_raw = parsed.get("highlights") if isinstance(parsed.get("highlights"), list) else []
    highlights: list[str] = []
    for value in highlight_raw:
        path = str(value or "").strip().replace("\\", "/").lstrip("/")
        if path not in meta_by_path:
            path = title_to_path.get(path.lower(), "")
        if path in meta_by_path and path not in highlights:
            highlights.append(path)
    if not conversational and not highlights:
        highlights = [str(item["path"]) for item in context_hits[:5]]
    references: list[dict[str, str]] = []
    raw_refs = parsed.get("references") if isinstance(parsed.get("references"), list) else []
    for item in raw_refs:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "").strip().replace("\\", "/").lstrip("/")
        if path not in meta_by_path:
            path = title_to_path.get(path.lower(), "")
        if path not in meta_by_path:
            continue
        meta = meta_by_path[path]
        reference = {
            "path": path,
            "title": str(meta.get("title") or item.get("title") or path),
            "core": str(meta.get("core") or item.get("core") or core_of_path(path)),
        }
        if reference not in references:
            references.append(reference)
    if not conversational and not references:
        references = [
            {
                "path": str(item["path"]),
                "title": str(item.get("title") or item["path"]),
                "core": str(item.get("core") or core_of_path(str(item["path"]))),
            }
            for item in context_hits[:6]
        ]
    if conversational:
        highlights = []
        references = []
    return {
        "ok": True,
        "query": text,
        "answer": answer[:4000],
        "focus": focus,
        "actions": ui_actions,
        "mutations": mutations,
        "delegated": delegated,
        "highlights": highlights[:20],
        "references": references[:10],
        "conversational": conversational,
        "expanded_query": expanded_query,
        "model_id": describe_atlas_aux_route("atlas_librarian"),
        "model_error": None,
    }
