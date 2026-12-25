/**
 * fixtures.ts — isolated temp directories, reproducible artifacts and digests.
 *
 * Why this exists: updater E2E tests mutate a Savant home (swap `app.asar`,
 * replace `state.db`, delete `.env`), and a test that touches the developer's
 * real install is worse than no test. Everything here lives under
 * `os.tmpdir()` in a `mkdtemp` directory, is created on demand, and is removed
 * by `cleanup()`.
 *
 * The artifact helpers exist so a test never carries a 200 KB literal: the same
 * seed always yields the same bytes, so a digest constant stays valid, and
 * `deterministicBytes` is cheap enough to build a few hundred KB inline.
 *
 * Deliberately free of Electron and product imports: the fixtures describe the
 * SHAPE of an install, so a change in the product cannot silently rewrite them.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** A temp directory that must be cleaned up by the caller. */
export type TempDir = {
  /** Absolute path of the created directory. */
  dir: string
  /** Idempotent: safe to call twice, in an `afterEach` and in `afterAll`. */
  cleanup: () => Promise<void>
}

/** Named locations inside a fake Savant install. */
export type SavantPaths = {
  /** Install root: `<dir>/savant`. */
  root: string
  appAsar: string
  appAsarUnpacked: string
  runtime: string
  configYaml: string
  envFile: string
  stateDb: string
  atlas: string
  skills: string
  installState: string
  installLock: string
  /** Directory the updater downloads into (`<sha256>.dl` lives here). */
  downloads: string
}

/** A fake Savant install plus the helpers a test needs to poke at it. */
export type SavantInstall = {
  /** The isolated mkdtemp directory that owns everything below. */
  outerDir: string
  paths: SavantPaths
  /** Absolute path for a path relative to the install root. */
  resolve: (relative: string) => string
  exists: (relative: string) => boolean
  read: (relative: string) => string
  write: (relative: string, content: string | Uint8Array) => void
  cleanup: () => Promise<void>
}

/** Create `<tmpdir>/savant-e2e-XXXXXX` and return it with its cleanup. */
export async function makeTempDir(prefix = 'savant-e2e-'): Promise<TempDir> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  let done: Promise<void> | null = null
  return {
    dir,
    cleanup: (): Promise<void> => {
      // Idempotent: one removal, shared by every later caller.
      done ??= removeTree(dir)
      return done
    }
  }
}

/**
 * Remove a directory tree, retrying transient Windows lock errors.
 *
 * `EPERM`/`EBUSY`/`ENOTEMPTY` show up whenever a handle is still closing (a
 * write stream just ended, an antivirus scan started). They clear in
 * milliseconds, so a short retry beats failing the whole test.
 */
export async function removeTree(target: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fsp.rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY' && code !== 'EACCES') throw error
      await sleep(50 * (attempt + 1))
    }
  }
  // Last resort: leave it. A leftover temp dir is noise, not a failure.
}

/** SHA-256 of a file, streamed. */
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

/** SHA-256 of an in-memory buffer. */
export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Deterministic byte array of `size` bytes for a given `seed`.
 *
 * SHA-256 in counter mode: reproducible across platforms and Node versions (a
 * PRNG in the test file would drift), and free of the short cycles a toy LCG
 * produces — which matters when the bytes have to survive gzip or a Range split.
 */
export function deterministicBytes(size: number, seed = 'savant-e2e'): Buffer {
  if (!Number.isFinite(size) || size < 0) throw new Error(`deterministicBytes: bad size ${size}`)
  const chunks: Buffer[] = []
  let produced = 0
  let counter = 0
  while (produced < size) {
    const block = createHash('sha256').update(`${seed}:${counter}`).digest()
    chunks.push(block)
    produced += block.length
    counter += 1
  }
  return Buffer.concat(chunks).subarray(0, size)
}

/** Flip `length` bytes at `offset` (XOR `xor`) — a payload with the wrong digest. */
export function flipBytes(bytes: Uint8Array, offset: number, length = 1, xor = 0xff): Buffer {
  const out = Buffer.from(bytes)
  for (let i = offset; i < Math.min(out.length, offset + length); i += 1) out[i] = out[i]! ^ (xor & 0xff)
  return out
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Poll `predicate` until it returns a truthy value, or throw after `timeoutMs`. */
export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5_000
  const intervalMs = opts.intervalMs ?? 25
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  for (;;) {
    try {
      const value = await predicate()
      if (value) return value
      lastError = null
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) {
      const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
      throw new Error(`waitFor timed out after ${timeoutMs}ms (${opts.label ?? 'condition'}${detail})`)
    }
    await sleep(intervalMs)
  }
}

/** Poll `predicate` until it is falsy (e.g. a lock file disappears). */
export async function waitForAbsent(
  predicate: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<void> {
  await waitFor(async () => !(await predicate()), opts)
}

/** Files written into the fake install: small, but shaped like the real ones. */
const INSTALL_FILES: Array<{ relative: string; content: string | Uint8Array }> = [
  {
    relative: 'app.asar',
    // Not a real asar, but a recognisable header so a test can tell "the new
    // bundle landed" from "the old one is still here".
    content: deterministicBytes(4096, 'app-asar-v1')
  },
  { relative: 'app.asar.unpacked/package.json', content: '{"name":"savant-unpacked","version":"0.0.0"}\n' },
  { relative: 'app.asar.unpacked/README.txt', content: 'unpacked native payload\n' },
  { relative: 'runtime/python.exe', content: deterministicBytes(1024, 'runtime-python') },
  { relative: 'runtime/node.exe', content: deterministicBytes(1024, 'runtime-node') },
  { relative: 'config.yaml', content: 'model: placeholder\nlog_level: INFO\n' },
  { relative: '.env', content: 'HERMES_API_KEY=fixture-not-a-secret\n' },
  {
    relative: 'state.db',
    // SQLite header + filler: enough for a "is this a database file" check
    // while staying trivially cheap to write.
    content: Buffer.concat([Buffer.from('SQLite format 3\u0000', 'utf8'), deterministicBytes(2048, 'state-db')])
  },
  { relative: 'atlas/README.md', content: '# atlas\n' },
  { relative: 'atlas/index.json', content: '{"entries":[]}\n' },
  { relative: 'skills/example/SKILL.md', content: '---\nname: example\ndescription: fixture skill\n---\n' }
]

/**
 * Create an isolated fake Savant install.
 *
 * Layout mirrors a packaged install closely enough that path-handling code can
 * be exercised: `app.asar` + `app.asar.unpacked/`, `runtime/`, `config.yaml`,
 * `.env`, `state.db` (SQLite header), `atlas/`, `skills/`, plus the empty
 * `install-state.json` / `install.lock` homes and a `downloads/` directory for
 * `<sha256>.dl`.
 */
export async function createSavantInstall(prefix = 'savant-e2e-'): Promise<SavantInstall> {
  const temp = await makeTempDir(prefix)
  const root = path.join(temp.dir, 'savant')

  for (const file of INSTALL_FILES) {
    const target = path.join(root, file.relative)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, file.content)
  }

  const downloads = path.join(temp.dir, 'downloads')
  await fsp.mkdir(downloads, { recursive: true })

  const paths: SavantPaths = {
    root,
    appAsar: path.join(root, 'app.asar'),
    appAsarUnpacked: path.join(root, 'app.asar.unpacked'),
    runtime: path.join(root, 'runtime'),
    configYaml: path.join(root, 'config.yaml'),
    envFile: path.join(root, '.env'),
    stateDb: path.join(root, 'state.db'),
    atlas: path.join(root, 'atlas'),
    skills: path.join(root, 'skills'),
    installState: path.join(root, 'install-state.json'),
    installLock: path.join(root, 'install.lock'),
    downloads
  }

  const resolve = (relative: string): string => path.join(root, relative)
  const write = (relative: string, content: string | Uint8Array): void => {
    const target = resolve(relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }

  return {
    outerDir: temp.dir,
    paths,
    resolve,
    exists: (relative: string): boolean => fs.existsSync(resolve(relative)),
    read: (relative: string): string => fs.readFileSync(resolve(relative), 'utf8'),
    write,
    cleanup: temp.cleanup
  }
}
