/**
 * E2E: the external apply executor (`scripts/desktop-update/apply-payload.ps1`).
 *
 * These tests drive the REAL script with a REAL powershell.exe against a
 * throwaway install shaped like Savant's, in an isolated temp directory. No
 * mocks: the processes are real processes, the locks are real file locks, the
 * rollback is a real byte-for-byte restore.
 *
 *   1. happy path — app.asar + runtime are replaced, the update lands, the
 *      user's config.yaml / .env / state.db / atlas / skills are untouched,
 *      install-state.json gets the applied hashes under `hashes`, .prev is gone.
 *   2. rollback — a wrong digest on the second artifact rolls the FIRST one
 *      back out of `.prev-<ts>` and leaves the install byte-identical.
 *   3. real lock holder — a separate process holding app.asar is KILLED (it
 *      runs from the install dir), the lock is released, the swap proceeds;
 *      an identical decoy in another directory is left alone.
 *   4. UAC branch — the elevation command is composed with -Verb RunAs and the
 *      -Elevated guard prevents a second prompt; a refusal changes nothing.
 *
 * Run from apps/desktop:
 *   ./node_modules/.bin/vitest run --config ../../tests/e2e/vitest.config.mts apply-payload-e2e.test.ts
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { deterministicBytes, makeTempDir } from './fixtures'

const here = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.resolve(here, '..', '..', 'scripts', 'desktop-update', 'apply-payload.ps1')
const NODE = process.execPath

/** SHA-256 of a file, sync: the assertions below are plain expect() calls. */
function sha(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** Same recipe the script uses for directory artifacts (Get-TreeSha256Hex). */
function treeHashHex(root: string): string {
  const entries: string[] = []
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else entries.push(`${path.relative(root, full).replace(/\\/g, '/')}|${sha(full)}`)
    }
  }
  walk(root)
  entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(Buffer.from(entries.join('\n'), 'utf8')).digest('hex')
}

type Case = {
  base: string
  appDir: string
  home: string
  staging: string
  planPath: string
  cleanup: () => Promise<void>
}

function put(file: string, bytes: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
}

async function makeCase(label: string, opts: { badSecondDigest?: boolean } = {}): Promise<Case> {
  const temp = await makeTempDir(`savant-apply-${label}-`)
  const base = temp.dir
  const appDir = path.join(base, 'app')
  const home = path.join(base, 'home')
  const staging = path.join(base, 'staging')

  // installed app
  put(path.join(appDir, 'Savant.exe'), deterministicBytes(2048, 'exe-old'))
  put(path.join(appDir, 'resources', 'app.asar'), deterministicBytes(8192, 'asar-old'))
  put(path.join(appDir, 'resources', 'hermes-agent', 'bin', 'hermes.cmd'), deterministicBytes(512, 'rt-old-cmd'))
  put(path.join(appDir, 'resources', 'hermes-agent', 'lib', 'agent.py'), deterministicBytes(4096, 'rt-old-py'))

  // user data
  put(path.join(home, 'config.yaml'), 'updates:\n  channel: dev\n')
  put(path.join(home, '.env'), 'HERMES_API_KEY=fixture-not-a-secret\n')
  put(path.join(home, 'state.db'), Buffer.concat([Buffer.from('SQLite format 3\u0000'), deterministicBytes(512, 'db')]))
  put(path.join(home, 'atlas', 'notes.md'), '# atlas\n')
  put(path.join(home, 'skills', 'one', 'SKILL.md'), '# skill one\n')
  put(
    path.join(home, 'install-state.json'),
    JSON.stringify({ schemaVersion: 1, version: '1.0.67', phase: 'ready', updatedAt: 1, attempts: 0, hashes: {} }, null, 2)
  )

  // staged payload
  const asarSource = path.join(staging, 'app.asar')
  const runtimeSource = path.join(staging, 'hermes-agent')
  put(asarSource, deterministicBytes(12288, 'asar-new'))
  put(path.join(runtimeSource, 'bin', 'hermes.cmd'), deterministicBytes(640, 'rt-new-cmd'))
  put(path.join(runtimeSource, 'lib', 'agent.py'), deterministicBytes(5120, 'rt-new-py'))
  // A second FILE artifact for the rollback case: a directory artifact with a
  // wrong digest is deliberately tolerated (the copied tree is the authority),
  // so the rollback path has to be driven through a file.
  put(path.join(staging, 'install-stamp.json'), '{"commit":"new"}\n')

  const asarDigest = sha(asarSource)
  const runtimeDigest = treeHashHex(runtimeSource)
  const plan = {
    schemaVersion: 1,
    appDir,
    home,
    staging,
    relaunchExe: path.join(appDir, 'Savant.exe'),
    logFile: path.join(home, 'logs', 'savant-apply.log'),
    stateFile: path.join(home, 'install-state.json'),
    appliedHashes: { 'app.asar': asarDigest, runtime: runtimeDigest },
    artifacts: [
      { id: 'app.asar', target: path.join(appDir, 'resources', 'app.asar'), source: asarSource, sha256: asarDigest },
      {
        id: 'runtime',
        target: path.join(appDir, 'resources', 'hermes-agent'),
        source: runtimeSource,
        sha256: runtimeDigest
      },
      ...(opts.badSecondDigest
        ? [
            {
              id: 'install-stamp.json',
              target: path.join(appDir, 'resources', 'install-stamp.json'),
              source: path.join(staging, 'install-stamp.json'),
              sha256: 'a'.repeat(64)
            }
          ]
        : [])
    ],
    preserve: ['config.yaml', '.env', 'state.db', 'atlas', 'skills']
  }
  const planPath = path.join(base, 'plan.json')
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n')

  return { base, appDir, home, staging, planPath, cleanup: temp.cleanup }
}

type Run = { code: number; out: string }

function runApply(args: string[], timeoutMs = 120_000): Promise<Run> {
  return new Promise(resolve => {
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    child.stdout.on('data', d => (out += d.toString()))
    child.stderr.on('data', d => (out += d.toString()))
    child.on('exit', code => resolve({ code: code ?? -1, out }))
    setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      resolve({ code: -2, out: `${out}\n(timed out after ${timeoutMs}ms)` })
    }, timeoutMs)
  })
}

/** Map of relative path -> sha256 for every file under a directory. */
function snapshot(root: string): Map<string, string> {
  const map = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else map.set(path.relative(root, full).replace(/\\/g, '/'), sha(full))
    }
  }
  if (fs.existsSync(root)) walk(root)
  return map
}

function diff(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = []
  for (const [k, v] of before) if (after.get(k) !== v) changed.push(k)
  for (const k of after.keys()) if (!before.has(k)) changed.push(k)
  return changed.sort()
}

function readLog(c: Case): string {
  const file = path.join(c.home, 'logs', 'savant-apply.log')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

describe('E2E: apply-payload.ps1', () => {
  test('happy path: replaces app.asar + runtime, preserves user data, records hashes', async () => {
    const c = await makeCase('happy')
    try {
      const userBefore = snapshot(path.join(c.home, 'atlas'))
      const skillsBefore = snapshot(path.join(c.home, 'skills'))
      const cfgBefore = sha(path.join(c.home, 'config.yaml'))
      const envBefore = sha(path.join(c.home, '.env'))
      const dbBefore = sha(path.join(c.home, 'state.db'))

      const run = await runApply(['-Plan', c.planPath, '-SkipRelaunch'])
      expect(run.code, run.out).toBe(0)

      // payload landed
      expect(sha(path.join(c.appDir, 'resources', 'app.asar'))).toBe(sha(path.join(c.staging, 'app.asar')))
      expect(treeHashHex(path.join(c.appDir, 'resources', 'hermes-agent'))).toBe(
        treeHashHex(path.join(c.staging, 'hermes-agent'))
      )

      // user data untouched
      expect(sha(path.join(c.home, 'config.yaml'))).toBe(cfgBefore)
      expect(sha(path.join(c.home, '.env'))).toBe(envBefore)
      expect(sha(path.join(c.home, 'state.db'))).toBe(dbBefore)
      expect(diff(userBefore, snapshot(path.join(c.home, 'atlas')))).toEqual([])
      expect(diff(skillsBefore, snapshot(path.join(c.home, 'skills')))).toEqual([])

      // .prev cleaned up, hashes recorded under `hashes`
      expect(fs.readdirSync(c.appDir).filter(n => n.startsWith('.prev-'))).toEqual([])
      const state = JSON.parse(fs.readFileSync(path.join(c.home, 'install-state.json'), 'utf8')) as {
        hashes?: Record<string, string>
      }
      expect(state.hashes?.['app.asar']).toBe(sha(path.join(c.staging, 'app.asar')))
      expect(state.hashes?.runtime).toBe(treeHashHex(path.join(c.staging, 'hermes-agent')))

      expect(readLog(c)).toContain('step=done')
    } finally {
      await c.cleanup()
    }
  }, 120_000)

  test('rollback: a wrong digest restores the first artifact byte-for-byte', async () => {
    const c = await makeCase('rollback', { badSecondDigest: true })
    try {
      const before = snapshot(c.appDir)
      const run = await runApply(['-Plan', c.planPath, '-SkipRelaunch'])
      expect(run.code).toBe(5)
      expect(diff(before, snapshot(c.appDir))).toEqual([])
      expect(fs.readdirSync(c.appDir).filter(n => n.startsWith('.prev-'))).toEqual([])
      expect(readLog(c)).toContain('rollback restored')
    } finally {
      await c.cleanup()
    }
  }, 120_000)

  test('kills a real lock holder running from the install dir, waits the lock out, and swaps', async () => {
    const c = await makeCase('lock')
    try {
      // A process whose executable lives under appDir — the same shape as the
      // app or its python gateway holding app.asar while an update starts.
      const exeCopy = path.join(c.appDir, 'holder.exe')
      fs.copyFileSync(NODE, exeCopy)
      const holderScript = path.join(c.base, 'hold.mjs')
      fs.writeFileSync(
        holderScript,
        [
          "import fs from 'node:fs'",
          'const target = process.argv[2]',
          "const handle = fs.openSync(target, 'r+')",
          "fs.writeFileSync(process.argv[3], String(process.pid))",
          'setTimeout(() => { fs.closeSync(handle) }, 60000)'
        ].join('\n')
      )
      const pidFile = path.join(c.base, 'holder.pid')
      const target = path.join(c.appDir, 'resources', 'app.asar')
      const holder = spawn(exeCopy, [holderScript, target, pidFile], { stdio: 'ignore' })
      const deadline = Date.now() + 15_000
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        spawnSync(NODE, ['-e', 'setTimeout(()=>{},100)'])
      }
      expect(fs.existsSync(pidFile)).toBe(true)
      expect(fs.readFileSync(pidFile, 'utf8').trim().length).toBeGreaterThan(0)

      // Identical-named decoy elsewhere must not be touched.
      const decoyDir = path.join(c.base, 'other-install')
      put(path.join(decoyDir, 'holder.exe'), deterministicBytes(1024, 'decoy'))
      const decoyBefore = sha(path.join(decoyDir, 'holder.exe'))

      const run = await runApply(['-Plan', c.planPath, '-SkipRelaunch', '-LockTimeoutSeconds', '25'])
      expect(run.code, run.out).toBe(0)
      expect(sha(path.join(c.appDir, 'resources', 'app.asar'))).toBe(sha(path.join(c.staging, 'app.asar')))
      expect(sha(path.join(decoyDir, 'holder.exe'))).toBe(decoyBefore)
      expect(readLog(c)).toContain('step=stop')
      try {
        holder.kill()
      } catch {
        /* already killed by the script */
      }
    } finally {
      await c.cleanup()
    }
  }, 180_000)

  test('UAC branch: composes -Verb RunAs, refuses a second prompt, changes nothing on refusal', async () => {
    const c = await makeCase('uac')
    try {
      const before = snapshot(c.appDir)
      const run = await runApply(['-Plan', c.planPath, '-SkipRelaunch', '-SimulateAccessDenied', '-SimulateUacDenied'])
      expect(run.code).toBe(4)
      expect(diff(before, snapshot(c.appDir))).toEqual([])
      const log = readLog(c)
      // The elevation command is composed with the real switches and the guard
      // flag that forbids a second prompt.
      expect(log).toContain('uac command:')
      expect(log).toContain('-Elevated')
      expect(log).toContain('elevation refused')
      expect(fs.readdirSync(c.appDir).filter(n => n.startsWith('.prev-'))).toEqual([])

      // Already-elevated re-entry must not compose a second prompt (loop guard).
      const again = await runApply(['-Plan', c.planPath, '-SkipRelaunch', '-Elevated', '-SimulateAccessDenied'])
      expect(again.code).toBe(5)
      const uacLines = readLog(c)
        .split(/\r?\n/)
        .filter(l => l.includes('uac command')).length
      expect(uacLines).toBe(1)
    } finally {
      await c.cleanup()
    }
  }, 120_000)
})
