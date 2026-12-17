---
name: archive-onboard
description: "Deep onboarding of an existing or legacy project into the Archive graph (read minimally, upsert cards)."
version: 1.0.0
author: "Savant / Hermes Archive"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [archive, onboard, architecture, memory, wiki]
    related_skills: [archive-memory, systematic-debugging]
---

# Archive Onboard

Use this skill to integrate an existing, old-version Savant, foreign or
AI-generated project into the local Archive **without rereading the whole
repository**. Deterministic scanning is done by tooling; the model only reads a
small, curated slice and writes validated notes.

## Step-by-step protocol

1. **Orient and check status.**
   - Call `archive_map()` and `/archive status` (or `archive_search` when a core
     already exists) to see whether this project has a sub-core and whether
     `ARCHITECTURE.md` is `up to date`, `stale` or `missing`.
2. **Run the deterministic scan if needed.**
   - If missing/stale: run `archive_generate_architecture(root_path)` or
     `/archive scan [path|slug]` (add `--force` only when a deliberate refresh
     is wanted). This writes `ARCHITECTURE.md` (git-excluded via
     `.git/info/exclude`), creates `cores/<slug>/` and deterministic base
     cards with zero LLM calls.
3. **Read only the curated slice.**
   - Read `ARCHITECTURE.md` (stack overview, entry points, key symbols, tree),
     `README.md`, root configs/manifests (`package.json`, `pyproject.toml`,
     `Cargo.toml`, `go.mod`) and **2–4 main entry-point files** only.
   - Do not read the entire repository sequentially, do not dump vendored or
     generated directories, and do not read `LOG.md` wholesale.
4. **Extract knowledge.**
   - Identify 5–10 main entities/modules, architecture decisions and
     gotchas/constraints from the curated slice and the deterministic cards.
5. **Write strictly through `archive_upsert_note`.**
   - One call per note: `core=<slug>`, `category` in
     `{entities, decisions, gotchas, concepts}` (or `_core` +
     `patterns`/`identity` for global notes), a stable lowercase `slug`,
     `title`, `body`, optional `tags` / `links`.
   - Search-Before-Write is mandatory: first inspect `similar_existing` in the
     response and `archive_search` hits; update or merge instead of duplicating.
     Never overwrite a `reviewed: true` note (`force` is reserved for explicit
     human requests).
   - Keep `reviewed=False` for AI-authored cards and record `source_session`.
   - Link related notes with `[[wikilinks]]`: between the overview, decisions,
     entities, gotchas and `_core/patterns/project-architecture` (or the
     appropriate `_core/patterns/` note).
6. **Verify.**
   - Run `/archive status` (or `archive_search`) to confirm note/link counts
     and `architecture: up to date`; inspect the written cards with
     `archive_read` and `archive_links`.

## Rules

- **Never read the whole codebase.** `ARCHITECTURE.md` + manifests + README +
  entry points are the evidence budget.
- **No duplicates.** Search before every write; same slug or close title means
  update/report, not a second note.
- **Reviewed notes are sacred.** Existing `reviewed: true` notes stay
  untouched, even under `--force`.
- **Deterministic first.** `/archive scan` owns base cards; this skill adds
  judgement only where an extra entity/decision/gotcha is warranted.
