/**
 * Did anything rewrite the payload this install is running from?
 *
 * Electron's own guard for this is the `EnableEmbeddedAsarIntegrityValidation`
 * fuse: it compares app.asar against a digest embedded in the executable before
 * loading it. That guard cannot coexist with a payload update -- the whole point
 * of the split is replacing app.asar while the executable stays put, and the
 * digest baked into that executable would then name a file that no longer
 * exists, so Electron refuses to start. Turning the fuse off is what makes the
 * split possible; this check is what replaces the guard it took with it.
 *
 * What it does and does not buy, stated plainly:
 *   - it catches truncation, a half-finished swap, an antivirus quarantine and
 *     any edit that did not also touch install-state.json -- the realistic
 *     failures, and the ones that leave a boot loop;
 *   - it is NOT an attacker-resistant boundary. It runs from inside the payload
 *     it checks, and a writer who can replace app.asar can usually rewrite the
 *     recorded digests too. The fuse was the boundary; this is a tripwire.
 *
 * Keys are namespaced so the artifact digest (what the manifest promises, used
 * to decide a part needs no re-download) never has to be confused with the tree
 * digest (what is on disk right now, used to detect a change).
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Digest of the app.asar file itself -- verifiable directly against the file. */
export const ASAR_HASH_KEY = 'app.asar'
/**
 * Digest of the app.asar.unpacked ARCHIVE the manifest names.
 *
 * Compared feed-to-record to decide whether this install already has that
 * part; never compared against the directory, because a zip and the tree it
 * expands to are different bytes.
 */
export const UNPACKED_ARTIFACT_KEY = 'app.asar.unpacked'
/** Digest of the unpacked directory as it stands on disk -- the integrity half. */
export const UNPACKED_TREE_KEY = 'app.asar.unpacked.tree'
/** Digest of the Python runtime archive, as the manifest names it. */
export const RUNTIME_HASH_KEY = 'runtime'

export interface IntegrityFinding {
  name: string
  expected: string
  actual: string
  path: string
}

export interface IntegrityReport {
  /** True when nothing recorded disagrees with what is on disk. */
  ok: boolean
  /** Keys that were checked (present in both the record and on disk). */
  checked: string[]
  /** Recorded digests whose files hash to something else. */
  mismatches: IntegrityFinding[]
  /** Recorded digests whose files are gone entirely. */
  missing: string[]
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return hash.digest('hex')
}

/**
 * Stable digest of a directory tree.
 *
 * Each entry contributes `relpath\0sha256(content)\n` in sorted order, so the
 * result changes when a file is added, removed, renamed or edited, and does not
 * change with mtimes, directory iteration order or the platform's path
 * separator (entries are always POSIX-relative).
 */
export async function sha256Tree(root: string): Promise<string> {
  const entries: string[] = []

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let names: fs.Dirent[]
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const absolute = path.join(dir, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(absolute, relative)
      } else if (entry.isFile()) {
        entries.push(`${relative}\0${await sha256File(absolute)}\n`)
      }
      // Symlinks and other specials are deliberately not contributing: the
      // payload never ships them, and hashing a link target would let a link
      // swap move the digest without touching a byte of the payload.
    }
  }

  await walk(root, '')
  return createHash('sha256').update(entries.join(''), 'utf8').digest('hex')
}

/**
 * Compare the recorded digests against the installed payload.
 *
 * A missing record is not a failure -- a fresh install has nothing recorded
 * yet, and refusing to boot it would be worse than the tampering this exists to
 * catch. Only a digest that IS recorded and disagrees is a finding.
 */
export async function verifyInstalledPayload(opts: {
  resourcesDir: string
  hashes: Record<string, string>
  treeDigest?: (root: string) => Promise<string>
}): Promise<IntegrityReport> {
  const { resourcesDir, hashes } = opts
  const digestTree = opts.treeDigest ?? sha256Tree
  const report: IntegrityReport = { ok: true, checked: [], mismatches: [], missing: [] }

  const compare = async (name: string, target: string, expected: string, digest: (p: string) => Promise<string>) => {
    if (!expected) return
    let actual: string
    try {
      actual = await digest(target)
    } catch {
      // An unreadable file is reported as missing rather than as a mismatch:
      // we do not know what it hashes to, so claiming it differs would be a
      // guess dressed up as a finding.
      report.missing.push(name)
      report.ok = false
      return
    }
    report.checked.push(name)
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      report.mismatches.push({ name, expected, actual, path: target })
      report.ok = false
    }
  }

  await compare(ASAR_HASH_KEY, path.join(resourcesDir, 'app.asar'), hashes[ASAR_HASH_KEY] ?? '', sha256File)

  const unpacked = path.join(resourcesDir, 'app.asar.unpacked')
  const recordedTree = hashes[UNPACKED_TREE_KEY]
  if (recordedTree) {
    if (!fs.existsSync(unpacked)) {
      report.missing.push(UNPACKED_TREE_KEY)
      report.ok = false
    } else {
      await compare(UNPACKED_TREE_KEY, unpacked, recordedTree, digestTree)
    }
  }

  return report
}

/** One line per finding, for the log. Empty when the payload is intact. */
export function describeIntegrityReport(report: IntegrityReport): string {
  if (report.ok) return `payload intact (${report.checked.length} artifact(s) checked)`
  const parts: string[] = []
  for (const finding of report.mismatches) {
    parts.push(`${finding.name} expected ${finding.expected.slice(0, 12)}… got ${finding.actual.slice(0, 12)}…`)
  }
  for (const name of report.missing) parts.push(`${name} is recorded but missing`)
  return `payload verification FAILED: ${parts.join('; ')}`
}
