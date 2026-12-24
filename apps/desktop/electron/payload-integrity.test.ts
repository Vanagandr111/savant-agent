/**
 * Startup payload verification.
 *
 * The case that matters is the one the fuse used to catch: app.asar on disk no
 * longer being the file whose digest this install recorded. Everything here
 * runs against a real temp tree, because "the bytes changed" is the whole
 * subject.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  ASAR_HASH_KEY,
  UNPACKED_ARTIFACT_KEY,
  UNPACKED_TREE_KEY,
  describeIntegrityReport,
  sha256File,
  sha256Tree,
  verifyInstalledPayload
} from './payload-integrity'

let resources: string

const ASAR_BYTES = Buffer.from('the main process bundle, pretend')
const UNPACKED_BYTES = Buffer.from('a renderer chunk')

function writePayload(): void {
  fs.mkdirSync(resources, { recursive: true })
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(resources, 'app.asar'), ASAR_BYTES)
  fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'main.js'), UNPACKED_BYTES)
}

async function recordedHashes(): Promise<Record<string, string>> {
  return {
    [ASAR_HASH_KEY]: await sha256File(path.join(resources, 'app.asar')),
    [UNPACKED_ARTIFACT_KEY]: 'f'.repeat(64), // the manifest's zip digest, never compared to the tree
    [UNPACKED_TREE_KEY]: await sha256Tree(path.join(resources, 'app.asar.unpacked'))
  }
}

beforeEach(() => {
  resources = fs.mkdtempSync(path.join(os.tmpdir(), 'payload-integrity-'))
})

afterEach(() => {
  fs.rmSync(resources, { recursive: true, force: true })
})

describe('sha256Tree', () => {
  test('changes when a file is edited, added or removed', async () => {
    writePayload()
    const before = await sha256Tree(path.join(resources, 'app.asar.unpacked'))

    fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'main.js'), 'different')
    const edited = await sha256Tree(path.join(resources, 'app.asar.unpacked'))
    expect(edited).not.toBe(before)

    fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'extra.js'), 'x')
    const added = await sha256Tree(path.join(resources, 'app.asar.unpacked'))
    expect(added).not.toBe(edited)

    // Undo both edits: an addition removed again and the original bytes back
    // must reproduce the starting digest exactly.
    fs.rmSync(path.join(resources, 'app.asar.unpacked', 'dist', 'extra.js'))
    fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'main.js'), UNPACKED_BYTES)
    expect(await sha256Tree(path.join(resources, 'app.asar.unpacked'))).toBe(before)
  })

  test('is stable across mtimes and iteration order', async () => {
    writePayload()
    const first = await sha256Tree(path.join(resources, 'app.asar.unpacked'))

    const past = new Date(Date.now() - 86_400_000)
    fs.utimesSync(path.join(resources, 'app.asar.unpacked', 'dist', 'main.js'), past, past)
    fs.utimesSync(path.join(resources, 'app.asar.unpacked'), past, past)

    expect(await sha256Tree(path.join(resources, 'app.asar.unpacked'))).toBe(first)
  })

  test('a missing directory digests to a stable value instead of throwing', async () => {
    const absent = path.join(resources, 'nope')
    const first = await sha256Tree(absent)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(await sha256Tree(absent)).toBe(first)
  })
})

describe('verifyInstalledPayload', () => {
  test('an untouched payload passes', async () => {
    writePayload()
    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes: await recordedHashes() })

    expect(report.ok).toBe(true)
    expect(report.mismatches).toEqual([])
    expect(report.missing).toEqual([])
    expect(report.checked).toContain(ASAR_HASH_KEY)
    expect(report.checked).toContain(UNPACKED_TREE_KEY)
    expect(describeIntegrityReport(report)).toContain('payload intact')
  })

  test('a rewritten app.asar is caught', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.writeFileSync(path.join(resources, 'app.asar'), Buffer.from('someone else\'s main process'))

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(false)
    expect(report.mismatches.map(finding => finding.name)).toEqual([ASAR_HASH_KEY])
    expect(describeIntegrityReport(report)).toContain('app.asar expected')
  })

  test('a tampered file inside app.asar.unpacked is caught', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'main.js'), 'payload')

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(false)
    expect(report.mismatches.map(finding => finding.name)).toEqual([UNPACKED_TREE_KEY])
  })

  test('a file dropped into the unpacked tree is caught', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'dist', 'evil.js'), 'x')

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(false)
    expect(report.mismatches.map(finding => finding.name)).toEqual([UNPACKED_TREE_KEY])
  })

  test('a recorded digest whose file is gone is missing, not a mismatch', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.rmSync(path.join(resources, 'app.asar'))

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(false)
    expect(report.missing).toEqual([ASAR_HASH_KEY])
    expect(report.mismatches).toEqual([])
  })

  test('a recorded unpacked tree whose directory is gone is missing', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.rmSync(path.join(resources, 'app.asar.unpacked'), { recursive: true })

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(false)
    expect(report.missing).toEqual([UNPACKED_TREE_KEY])
  })

  test('no recorded hashes is a pass with nothing checked', async () => {
    writePayload()
    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes: {} })

    expect(report.ok).toBe(true)
    expect(report.checked).toEqual([])
    expect(describeIntegrityReport(report)).toContain('0 artifact(s) checked')
  })

  test('the manifest zip digest is never compared against the tree', async () => {
    // A zip and the directory it expands to hash differently by construction:
    // treating them as the same key would report every healthy install as
    // tampered. Only UNPACKED_TREE_KEY is checked against the directory.
    writePayload()
    const hashes = {
      [ASAR_HASH_KEY]: await sha256File(path.join(resources, 'app.asar')),
      [UNPACKED_ARTIFACT_KEY]: '0'.repeat(64),
      [UNPACKED_TREE_KEY]: await sha256Tree(path.join(resources, 'app.asar.unpacked'))
    }

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(true)
    expect(report.checked).not.toContain(UNPACKED_ARTIFACT_KEY)
  })

  test('digest comparison ignores case', async () => {
    writePayload()
    const hashes = await recordedHashes()
    hashes[ASAR_HASH_KEY] = hashes[ASAR_HASH_KEY].toUpperCase()

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })

    expect(report.ok).toBe(true)
  })
})

describe('describeIntegrityReport', () => {
  test('names each finding', async () => {
    writePayload()
    const hashes = await recordedHashes()
    fs.writeFileSync(path.join(resources, 'app.asar'), 'tampered')
    fs.rmSync(path.join(resources, 'app.asar.unpacked'), { recursive: true })

    const report = await verifyInstalledPayload({ resourcesDir: resources, hashes })
    const text = describeIntegrityReport(report)

    expect(text).toContain('payload verification FAILED')
    expect(text).toContain('app.asar expected')
    expect(text).toContain('app.asar.unpacked.tree is recorded but missing')
  })
})
