from __future__ import annotations

import json
from pathlib import Path

import pytest

from atlas import ops, translator
from atlas.vault import AtlasVault


def _vault(tmp_path: Path) -> AtlasVault:
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo")
    return vault


def _note_body(paragraph: str = "Original paragraph.") -> str:
    return (
        "---\n"
        "id: demo/entities/parser\n"
        "title: Parser\n"
        "type: entity\n"
        "core: demo\n"
        "tags: [demo]\n"
        "reviewed: false\n"
        "---\n\n"
        "# Parser\n\n"
        f"{paragraph}\n\n"
        "`inline_code` and https://example.com and [[cores/demo/wiki/entities/other|Other]].\n\n"
        "```python\n"
        "print('do not translate')\n"
        "```\n"
    )


def _fake_aux(calls: list[int]):
    def _call(system_prompt: str, user_prompt: str, **kwargs) -> str:
        payload = json.loads(user_prompt)
        blocks = payload["blocks"]
        calls.append(len(blocks))
        return json.dumps({"blocks": [f"[RU] {block}" for block in blocks]})

    return _call


def test_translate_skips_code_frontmatter_and_keeps_wikilinks(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/entities/parser.md"
    original = _note_body()
    vault.write_note(rel, original)
    calls: list[int] = []
    result = translator.translate_note(vault, rel, "ru", aux_call=_fake_aux(calls))
    assert result["cached"] is False
    assert result["delta_blocks"] > 0
    assert (vault.root / rel).read_text(encoding="utf-8") == original
    text = result["translated"]
    assert "print('do not translate')" in text
    assert "`inline_code`" in text
    assert "https://example.com" in text
    assert "[[cores/demo/wiki/entities/other|Other]]" in text
    assert "[RU] Original paragraph." in text
    assert "id: demo/entities/parser" in text
    # The second call is an instant cache hit with zero LLM blocks.
    calls.clear()
    cached = translator.translate_note(vault, rel, "ru", aux_call=_fake_aux(calls))
    assert cached["cached"] is True and cached["delta_blocks"] == 0 and calls == []


def test_delta_translates_only_changed_blocks_and_drops_old_hashes(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/entities/parser.md"
    vault.write_note(rel, _note_body("First paragraph."))
    calls: list[int] = []
    aux = _fake_aux(calls)
    translator.translate_note(vault, rel, "ru", aux_call=aux)
    first_count = sum(calls)
    calls.clear()
    vault.write_note(rel, _note_body("Changed paragraph."))
    result = translator.translate_note(vault, rel, "ru", aux_call=aux)
    assert result["cached"] is False
    assert sum(calls) < first_count
    assert any("Changed paragraph." in item for item in result["translated"].splitlines())
    stored = translator.get_cached_translation(vault, rel, "ru")
    assert stored["cached"] is True and stored["stale"] is False
    assert "Changed paragraph." in stored["translated"] and "First paragraph." not in stored["translated"]


def test_move_delete_and_orphan_cache_cleanup(tmp_path):
    vault = _vault(tmp_path)
    old_rel = "cores/demo/wiki/entities/parser.md"
    new_rel = "cores/demo/wiki/entities/renamed.md"
    vault.write_note(old_rel, _note_body())
    translator.translate_note(vault, old_rel, "ru", aux_call=_fake_aux([]))
    version = ops.get_note(vault, old_rel)["version"]
    ops.move_note(vault, old_rel, new_rel, version, rewrite_links=False)
    conn = translator._open_existing(vault)
    assert conn is not None
    row = conn.execute("SELECT note_path FROM note_translations").fetchall()
    conn.close()
    assert [item["note_path"] for item in row] == [new_rel]
    version = ops.get_note(vault, new_rel)["version"]
    ops.delete_note(vault, new_rel, confirmed=True, expected_version=version)
    conn = translator._open_existing(vault)
    assert conn is not None and conn.execute("SELECT COUNT(*) FROM note_translations").fetchone()[0] == 0
    conn.close()
    # Orphan cleanup when a translated file disappears outside ops.
    orphan = "cores/demo/wiki/entities/orphan.md"
    vault.write_note(orphan, _note_body())
    translator.translate_note(vault, orphan, "ru", aux_call=_fake_aux([]))
    (vault.root / orphan).unlink()
    cleaned = translator.cleanup_orphans(vault)
    assert cleaned["removed"] == 1


def test_invalid_language_and_missing_note(tmp_path):
    vault = _vault(tmp_path)
    with pytest.raises(ValueError):
        translator.translate_note(vault, "cores/demo/wiki/entities/missing.md", "de")
    with pytest.raises(FileNotFoundError):
        translator.get_cached_translation(vault, "cores/demo/wiki/entities/missing.md", "ru")


def test_translation_error_is_reported_not_faked(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/entities/parser.md"
    vault.write_note(rel, _note_body())

    def boom(system_prompt: str, user_prompt: str, **kwargs) -> str:
        raise RuntimeError("provider timeout")

    monkeypatch.setattr(translator, "call_aux_model", boom)
    with pytest.raises(translator.TranslationError):
        translator.translate_note(vault, rel, "ru")
    # Nothing was stored under a fake translation.
    stored = translator.get_cached_translation(vault, rel, "ru")
    assert stored["cached"] is False


def test_large_note_is_chunked_and_each_chunk_is_compact(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/concepts/large.md"
    paragraphs = [f"Paragraph number {index} describes Savant Atlas chunking behavior in detail.\n" for index in range(18)]
    body = "---\nid: demo/large\ntitle: Large\ntype: concept\ncore: demo\ntags: [large]\n---\n\n# Large Note\n\n" + "\n".join(paragraphs)
    vault.write_note(rel, body)
    calls: list[tuple[int, int]] = []
    progress: dict = {}

    def aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        payload = json.loads(user_prompt)
        blocks = payload["blocks"]
        calls.append((len(blocks), sum(len(block) for block in blocks)))
        return json.dumps({"blocks": [f"RU {block}" for block in blocks]})

    result = translator.translate_note(vault, rel, "ru", aux_call=aux, progress=progress)
    assert result["cached"] is False
    assert result["chunks"] == len(calls) >= 3
    assert all(count <= translator.CHUNK_MAX_BLOCKS for count, _ in calls)
    assert all(chars <= translator.CHUNK_MAX_CHARS for _, chars in calls)
    assert sum(count for count, _ in calls) >= 18
    assert result["translated"].count("RU Paragraph number") == 18
    assert progress["done_chunks"] == result["chunks"]
    assert progress["total_chunks"] == result["chunks"]
    assert "RU Paragraph number 0" in str(progress["partial_markdown"])


def test_completed_chunks_survive_failed_chunk_and_resume_from_cache(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/concepts/partial.md"
    paragraphs = [f"Unique block {index} for partial translation recovery.\n" for index in range(14)]
    body = "---\nid: demo/partial\ntitle: Partial\ntype: concept\ncore: demo\ntags: [partial]\n---\n\n# Partial Note\n\n" + "\n".join(paragraphs)
    vault.write_note(rel, body)
    first_calls: list[int] = []

    def flaky(system_prompt: str, user_prompt: str, **kwargs) -> str:
        payload = json.loads(user_prompt)
        blocks = payload["blocks"]
        first_calls.append(len(blocks))
        if any("Unique block 13 " in block for block in blocks):
            raise RuntimeError("chunk timeout")
        return json.dumps({"blocks": [f"RU {block}" for block in blocks]})

    with pytest.raises(translator.TranslationError):
        translator.translate_note(vault, rel, "ru", aux_call=flaky)
    conn = translator._open_existing(vault)
    assert conn is not None
    row = conn.execute(
        "SELECT file_hash, blocks_json FROM note_translations WHERE note_path = ? AND lang = ?",
        (rel, "ru"),
    ).fetchone()
    conn.close()
    assert row is not None and str(row["file_hash"]).endswith(":partial")
    saved_hashes = {item["hash"] for item in translator._parse_blocks(str(row["blocks_json"]))}
    # All blocks except the failing last chunk are already persisted.
    failed_hashes = {
        translator._block_hash(f"Unique block {index} for partial translation recovery.")
        for index in range(14)
        if index >= 12
    }
    assert saved_hashes and not (saved_hashes & failed_hashes)
    retry_calls: list[int] = []

    def healthy(system_prompt: str, user_prompt: str, **kwargs) -> str:
        payload = json.loads(user_prompt)
        blocks = payload["blocks"]
        retry_calls.append(len(blocks))
        return json.dumps({"blocks": [f"RU {block}" for block in blocks]})

    retried = translator.translate_note(vault, rel, "ru", aux_call=healthy)
    assert retried["cached"] is False
    assert retried["delta_blocks"] < 14
    assert sum(retry_calls) == retried["delta_blocks"]
    assert retried["translated"].count("RU Unique block") == 14
    stored = translator.get_cached_translation(vault, rel, "ru")
    assert stored["cached"] is True and stored["stale"] is False


def test_background_translation_job_exposes_progress(tmp_path, monkeypatch):
    import time

    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/concepts/job.md"
    vault.write_note(rel, _note_body("Background job paragraph."))

    def fake_call(system_prompt: str, user_prompt: str, **kwargs) -> str:
        time.sleep(0.05)
        blocks = json.loads(user_prompt)["blocks"]
        return json.dumps({"blocks": [f"RU {block}" for block in blocks]})

    monkeypatch.setattr(translator, "call_aux_model", fake_call)
    start = translator.start_translation_job(vault, rel, "ru")
    assert start["status"] in {"running", "done"}
    for _ in range(100):
        status = translator.get_translation_job(start["job_id"])
        if status["status"] == "done":
            break
        time.sleep(0.02)
    assert status["status"] == "done"
    assert status["result"]["cached"] is False
    assert status["progress"]["total_chunks"] >= 1
    assert status["progress"]["partial_markdown"]
    assert "RU Background job paragraph." in status["result"]["translated"]


def test_malformed_chunk_count_splits_and_recovers(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/concepts/split.md"
    vault.write_note(
        rel,
        "---\nid: demo/split\ntitle: Split\ntype: concept\ncore: demo\ntags: [split]\n---\n\n# Split\n\nFirst paragraph.\n\nSecond paragraph.\n",
    )
    calls: list[int] = []

    def merging_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        blocks = json.loads(user_prompt)["blocks"]
        calls.append(len(blocks))
        # Simulate model merging blocks: return one fewer item on multi-block calls.
        items = [f"RU {block}" for block in blocks]
        if len(items) > 1:
            items = items[:-1]
        return json.dumps({"blocks": items})

    result = translator.translate_note(vault, rel, "ru", aux_call=merging_aux)
    assert result["ok"] is True
    assert "RU First paragraph." in result["translated"]
    assert "RU Second paragraph." in result["translated"]
    assert any(count == 1 for count in calls)


def test_aux_route_follows_smart_mode_when_slot_empty(monkeypatch):
    from atlas import aux_route

    monkeypatch.setattr(aux_route, "_get_auxiliary_route_own", lambda task: {}, raising=False)

    def fake_own(task):
        return {}

    monkeypatch.setattr("agent.auxiliary_task_config._get_auxiliary_task_config", fake_own)
    monkeypatch.setattr(
        aux_route,
        "_load_config",
        lambda: {
            "auxiliary": {
                "compression": {"provider": "custom", "model": "deepseek-v4.1-flash"},
                "title_generation": {"provider": "custom", "model": "deepseek-v4.1-flash"},
                "atlas_librarian": {"provider": "auto", "model": ""},
            }
        },
    )
    route = aux_route.resolve_atlas_aux_route("atlas_librarian")
    assert route["source"] == "smart"
    assert (route["provider"], route["model"]) == ("custom", "deepseek-v4.1-flash")
    explicit = aux_route.resolve_atlas_aux_route("other")
    assert explicit["source"] == "smart"
    monkeypatch.setattr(
        "agent.auxiliary_task_config._get_auxiliary_task_config",
        lambda task: {"provider": "custom", "model": "my-model"} if task == "atlas_translator" else {},
    )
    picked = aux_route.resolve_atlas_aux_route("atlas_translator")
    assert picked["source"] == "explicit" and picked["model"] == "my-model"
