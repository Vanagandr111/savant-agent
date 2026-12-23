---
name: atlas-memory
description: "Atlas memory: two-stage index-first search, token economy, Search-Before-Write."
version: 1.0.0
author: "Savant / Hermes Atlas"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [atlas, memory, wiki, graph, architecture]
    related_skills: [obsidian, systematic-debugging]
---

# Atlas Memory

## Overview

The Atlas is a local Markdown vault with two levels: the main core `_core/`
(global notes, registry, journal) and isolated sub-cores `cores/<slug>/`.
Default working context is `_core` plus the active project's sub-core.
Use the native tools; never dump whole files or the whole vault into context.

## Two-stage search (always this order)

1. **Orient in the tree (cheap, no FTS).**
   - Call `atlas_map` to see `_core/INDEX.md` and the active sub-core status.
   - If the active project has no sub-core yet, run `/atlas scan` (or the
     `atlas_generate_architecture` tool) to create `ARCHITECTURE.md` and the
     deterministic base cards.
   - If the project has `ARCHITECTURE.md`, read only the header, stack overview,
     entry points and the relevant symbol section. Do not read the whole tree on
     every step.
   - Read the active `cores/<slug>/INDEX.md` to find candidate notes.
2. **Drill down pointwise.**
   - `atlas_search(query, core=<slug>, mode="hybrid", limit=8)` then read the
     best hits with `atlas_read(path, start_line=..., end_line=...)`.
   - Use `atlas_links(path)` when you need inbound/outbound context; respect
     the graph's degree cap (hub nodes are not expanded automatically).
   - `mode="tree"` searches only the INDEX files; `mode="fts"` is BM25;
     `mode="hybrid"` adds capped 1-hop neighbours. Prefer `hybrid` by default.
   - `atlas_read` returns at most 400 lines per call; pass a line range for
     long notes and ask for more only when necessary.

## Architecture file

- `atlas_generate_architecture(root_path)` runs the bundled
  `any_txt_parser` deterministically (no LLM), writes `ARCHITECTURE.md`
  atomically at the project root and stores scan hashes in the core's
  `.scan_cache.json`. With `exclude_git=true` it appends `ARCHITECTURE.md` to
  `.git/info/exclude`; it never edits `.gitignore`.
- Use it when `atlas_map` reports a missing or stale architecture for a
  project, or before exploring an unfamiliar repository.

## Search-Before-Write

Before creating a note or ingesting new knowledge:

1. Search existing notes (`atlas_search`, `atlas_map`, INDEX files).
2. If a matching note exists, update it with `atlas_upsert_note` (it returns
   `similar_existing` and refuses `reviewed: true` notes unless `force=true`)
   instead of duplicating; preserve `reviewed: true` notes unless a human
   explicitly asks to change them.
3. Put new notes under `cores/<slug>/wiki/{entities,decisions,gotchas,concepts}/`
   and link related notes with wikilinks (`[[slug/note|alias]]`,
   `[[_core/patterns/name]]`).
4. Record provenance in frontmatter: `id`, `type`, `core`, `tags`, `links`,
   `reviewed`, `source_session`, `commit`, `updated`.
5. Keep the vault clean on your own initiative: when a note is stale, wrong or
   duplicated, remove it with `atlas_delete_note` — it moves the note to
   `.trash` (restorable), never unlinks it. Read the note first, merge what is
   still true into the surviving note, and never touch `INDEX.md`, `LOG.md` or
   `SCHEMA.md`.

## Token economy

- Prefer `atlas_map` + INDEX lines before any FTS query.
- Request `limit=3..8`; read narrow line ranges; avoid repeating the same note.
- Never read `LOG.md` wholesale; grep or read its tail with a line range.
- If the active core has no vault entry yet, report the hint (`/atlas scan`)
  instead of guessing project architecture from raw files.
