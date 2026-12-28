/**
 * Real Python-environment probe for a Savant runtime.
 *
 * A journal entry or marker only says an installer once finished; it does not
 * prove the venv can import the repo modules today. This runs the actual
 * interpreter: `<root>/venv/Scripts/python.exe -c "import hermes_bootstrap"`.
 * Pure enough to unit-test by injecting the spawn implementation.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export type PythonProbeResult = {
  ok: boolean
  python: string
  code: number | null
  stderr: string
  reason: 'ok' | 'missing-python' | 'import-failed' | 'timeout'
}

export function runtimePythonPath(root: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? path.join(root, 'venv', 'Scripts', 'python.exe')
    : path.join(root, 'venv', 'bin', 'python')
}

/**
 * Interpreters that may be the runtime's real environment: in-tree venv/.venv
 * first, then PM's recorded generation under `<home>/installs/<key>/facts.json`
 * (the PM-managed layout has no in-tree venv).
 */
export function runtimePythonCandidates(
  root: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync
): string[] {
  const candidates: string[] = []
  const suffix = platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  for (const name of ['venv', '.venv']) {
    candidates.push(path.join(root, name, suffix))
  }
  const home = path.dirname(path.resolve(root))
  const installs = path.join(home, 'installs')
  try {
    for (const entry of fs.readdirSync(installs)) {
      const facts = path.join(installs, entry, 'facts.json')
      try {
        const parsed = JSON.parse(fs.readFileSync(facts, 'utf8')) as {
          packages?: { venv?: { environment?: unknown } }
        }
        const env = parsed?.packages?.venv?.environment
        if (typeof env === 'string' && env) {
          const python = path.join(env, suffix)
          // A copied PM store from another home carries stale absolute paths;
          // only interpreters physically under this home belong to this runtime.
          if (path.resolve(python).toLowerCase().startsWith(path.resolve(home).toLowerCase())) {
            candidates.push(python)
          }
        }
      } catch {
        void 0
      }
    }
  } catch {
    void 0
  }
  return Array.from(new Set(candidates)).filter(exists)
}

type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd: string; timeout: number; encoding: 'utf8'; windowsHide: boolean }
) => {
  status: number | null
  signal?: NodeJS.Signals | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
  error?: Error & { code?: string }
}

export function probeRuntimePython(
  root: string,
  opts: { platform?: NodeJS.Platform; timeoutMs?: number; spawn?: SpawnLike; exists?: (p: string) => boolean } = {}
): PythonProbeResult {
  const platform = opts.platform ?? process.platform
  const exists = opts.exists ?? fs.existsSync
  const spawn = opts.spawn ?? (spawnSync as unknown as SpawnLike)
  const candidates = runtimePythonCandidates(root, platform, exists)
  const python = candidates[0] ?? runtimePythonPath(root, platform)

  if (!candidates.length) {
    return { ok: false, python, code: null, stderr: '', reason: 'missing-python' }
  }

  const result = spawn(python, ['-c', 'import hermes_bootstrap'], {
    cwd: root,
    timeout: opts.timeoutMs ?? 20_000,
    encoding: 'utf8',
    windowsHide: true
  })

  const stderr = String(result.stderr ?? result.error?.message ?? '').trim()
  if (result.error && (result.error as { code?: string }).code === 'ETIMEDOUT') {
    return { ok: false, python, code: null, stderr, reason: 'timeout' }
  }
  if (result.status !== 0) {
    return { ok: false, python, code: result.status, stderr, reason: 'import-failed' }
  }
  return { ok: true, python, code: 0, stderr, reason: 'ok' }
}
