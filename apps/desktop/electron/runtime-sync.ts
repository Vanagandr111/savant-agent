import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface RuntimeStamp {
  schemaVersion?: number
  commit?: string | null
  branch?: string | null
  version?: string | null
  installedAt?: string
}

export interface ReconcileTarget {
  commit?: string | null
  branch?: string | null
  version?: string | null
}

export interface RuntimeReconcileDecision {
  action: 'none' | 'bootstrap' | 'reset'
  reason: string
  actualCommit?: string | null
  recordedCommit?: string | null
}

const RUNTIME_STAMP_NAME = '.runtime-stamp.json'
const RESET_MARKER_NAME = '.runtime-reset-required'
const FALLBACK_COMMIT = /^0+$/

export function runtimeStampPath(root: string): string {
  return path.join(root, RUNTIME_STAMP_NAME)
}

export function runtimeResetMarkerPath(hermesHome: string): string {
  return path.join(hermesHome, RESET_MARKER_NAME)
}

export function isValidRuntimeCommit(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value) && !FALLBACK_COMMIT.test(value)
}

export function readRuntimeStamp(root: string): RuntimeStamp | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(runtimeStampPath(root), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as RuntimeStamp) : null
  } catch {
    return null
  }
}

/** Real HEAD of the checkout; null when .git is missing, git fails, or the answer is not a SHA. */
export function readRuntimeHead(root: string, gitBinary = 'git'): string | null {
  if (!fs.existsSync(path.join(root, '.git'))) {
    return null
  }
  try {
    const result = spawnSync(gitBinary, ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 8000,
      windowsHide: true
    })
    const sha = String(result.stdout || '').trim().split(/\s+/)[0] || ''
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null
  } catch {
    return null
  }
}

/** The bundled Savant provider plugin must be present and expose the Quasar v0.2 model. */
export function runtimeHasCurrentSavantProvider(root: string): boolean {
  try {
    const dir = path.join(root, 'plugins', 'model-providers', 'savant')
    const core = fs.readFileSync(path.join(dir, 'savant_core.py'), 'utf8')
    const yaml = fs.readFileSync(path.join(dir, 'plugin.yaml'), 'utf8')
    return /quasar-v0\.2/.test(core) && /version:\s*0\.2\.0/.test(yaml)
  } catch {
    return false
  }
}

/** Compare the packaged frontend stamp with the installed runtime (marker, stamp and real git HEAD). */
export function evaluateRuntimeReconcile(options: {
  root: string
  hermesHome: string
  target: ReconcileTarget
  readHead?: (root: string) => string | null
  exists?: (candidate: string) => boolean
}): RuntimeReconcileDecision {
  const exists = options.exists ?? fs.existsSync
  const rootExists = exists(options.root)
  const markerExists = exists(runtimeResetMarkerPath(options.hermesHome))
  const targetCommit = options.target.commit

  if (!rootExists) {
    return { action: 'bootstrap', reason: markerExists ? 'reset-marker-no-runtime' : 'runtime-missing' }
  }

  if (markerExists) {
    return { action: 'reset', reason: 'reset-marker' }
  }

  if (!isValidRuntimeCommit(targetCommit)) {
    return { action: 'none', reason: 'no-target-commit' }
  }

  const stamp = readRuntimeStamp(options.root)
  const readHead = options.readHead ?? (root => readRuntimeHead(root))
  if (!stamp) {
    // A bootstrap that was interrupted after the checkout landed on the target
    // commit must RESUME, not wipe and re-clone the whole tree from zero.
    const head = readHead(options.root)
    if (isValidRuntimeCommit(targetCommit) && head && head.toLowerCase() === targetCommit.toLowerCase()) {
      return { action: 'bootstrap', reason: 'runtime-incomplete-target', actualCommit: head }
    }
    return { action: 'reset', reason: 'runtime-stamp-missing' }
  }

  const recordedCommit = typeof stamp.commit === 'string' ? stamp.commit.trim().toLowerCase() : null
  if (recordedCommit !== targetCommit.toLowerCase()) {
    return { action: 'reset', reason: 'runtime-stamp-commit-mismatch', recordedCommit }
  }

  if (options.target.branch && stamp.branch !== options.target.branch) {
    return { action: 'reset', reason: 'runtime-stamp-branch-mismatch', recordedCommit }
  }

  if (options.target.version && stamp.version !== options.target.version) {
    return { action: 'reset', reason: 'runtime-stamp-version-mismatch', recordedCommit }
  }

  const actualCommit = readHead(options.root)
  if (!actualCommit) {
    // HEAD is unreadable: `.git` is gone (a copy-based publish) or `git` itself cannot
    // answer (missing from PATH, a broken repo). Every stamp check above already passed —
    // commit, branch and version all equal what this build installed — and the provider
    // plugin on disk is the same sanity check the match path uses, so the runtime IS this
    // build: wiping it restarts the 1.0.65 client loop (13× `reset: runtime-head-missing`
    // → delete → 30k-file re-clone → unreadable HEAD again). A stale runtime cannot get
    // here: its stamp was written for another commit and was rejected above.
    if (runtimeHasCurrentSavantProvider(options.root)) {
      return { action: 'none', reason: 'runtime-head-unreadable', recordedCommit }
    }
    return { action: 'reset', reason: 'runtime-head-missing', recordedCommit }
  }
  if (actualCommit.toLowerCase() !== targetCommit.toLowerCase()) {
    return { action: 'reset', reason: 'runtime-head-mismatch', actualCommit, recordedCommit }
  }
  if (!runtimeHasCurrentSavantProvider(options.root)) {
    return { action: 'reset', reason: 'runtime-provider-missing', actualCommit, recordedCommit }
  }

  return { action: 'none', reason: 'match', actualCommit, recordedCommit }
}

function powershellEncoded(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/**
 * Kill only Savant backend processes (python/pythonw/hermes) whose executable
 * lives under the Savant local-data root. Never touches the Electron app itself.
 */
export function killSavantRuntimeProcesses(
  hermesHome: string,
  options: { platform?: NodeJS.Platform; run?: typeof spawnSync; log?: (line: string) => void } = {}
): boolean {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return false
  }
  const savantRoot = path.resolve(path.dirname(hermesHome)) + path.sep
  const psRoot = savantRoot.replace(/'/g, "''")
  const script = [
    `$root = '${psRoot}'.TrimEnd('\\') + '\\'`,
    "Get-Process -ErrorAction SilentlyContinue | Where-Object {",
    '  try { $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } catch { $false }',
    '} | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }'
  ].join('\n')
  const run = options.run ?? spawnSync
  try {
    const result = run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', powershellEncoded(script)],
      { stdio: 'ignore', windowsHide: true, timeout: 15000 }
    )
    options.log?.(`[runtime] killed backend processes under ${savantRoot} (status ${result.status ?? 'n/a'})`)
    return result.status === 0
  } catch (error) {
    options.log?.(`[runtime] backend kill failed: ${String(error)}`)
    return false
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Remove the runtime code tree; a locked tree is renamed aside so bootstrap can start clean. */
export function removeRuntimeDirectory(
  root: string,
  options: { log?: (line: string) => void; attempts?: number } = {}
): { removed: boolean; leftover?: string } {
  const log = options.log ?? (() => undefined)
  if (removeTreeWithRetry(root, options.attempts ?? 5, log)) {
    log(`[runtime] removed old runtime at ${root}`)
    return { removed: true }
  }

  const leftover = `${root}.stale-${Date.now()}`
  try {
    fs.renameSync(root, leftover)
    log(`[runtime] runtime locked; moved aside to ${leftover}`)
    if (removeTreeWithRetry(leftover, 3, log)) {
      return { removed: true }
    }
    return { removed: true, leftover }
  } catch (error) {
    log(`[runtime] runtime rename aside failed: ${String(error)}`)
    return { removed: false, leftover: root }
  }
}

export function writeRuntimeStamp(
  root: string,
  target: { commit: string; branch?: string | null; version?: string | null }
): void {
  const payload: RuntimeStamp = {
    schemaVersion: 1,
    commit: target.commit,
    branch: target.branch ?? null,
    version: target.version ?? null,
    installedAt: new Date().toISOString()
  }
  fs.mkdirSync(root, { recursive: true })
  const file = runtimeStampPath(root)
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  fs.renameSync(temp, file)
}

export function clearRuntimeResetMarker(hermesHome: string): void {
  try {
    fs.rmSync(runtimeResetMarkerPath(hermesHome), { force: true })
  } catch {
    // Non-fatal: the next launch retries the reconciliation.
  }
}

function removeTreeWithRetry(target: string, attempts = 8, log: (line: string) => void = () => undefined): boolean {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
      if (!fs.existsSync(target)) {
        return true
      }
    } catch (error) {
      if (attempt === attempts) {
        log(`[runtime] remove failed after ${attempts} attempts for ${target}: ${String(error)}`)
      }
    }
    sleepSync(400 * Math.min(attempt, 4))
  }
  if (!fs.existsSync(target)) {
    return true
  }
  // Last chance for trees whose handles were released slowly: PowerShell's
  // Remove-Item clears read-only bits and handles spaces; run hidden.
  try {
    const script = `Remove-Item -LiteralPath '${target.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', powershellEncoded(script)], {
      stdio: 'ignore',
      timeout: 60000,
      windowsHide: true
    })
  } catch {
    // Fall through to the exists check.
  }
  return !fs.existsSync(target)
}

/** Best-effort removal of runtime trees a previous launch renamed aside while locked. */
export function cleanupStaleRuntimeDirs(hermesHome: string, log: (line: string) => void = () => undefined): void {
  const parent = path.dirname(defaultRuntimeRoot(hermesHome))
  const prefix = `${path.basename(defaultRuntimeRoot(hermesHome))}.stale-`
  try {
    for (const name of fs.readdirSync(parent)) {
      if (!name.startsWith(prefix)) {
        continue
      }
      if (removeTreeWithRetry(path.join(parent, name), 8, log)) {
        log(`[runtime] removed stale runtime tree ${name}`)
      } else {
        // Still held by a scanner or dying process; retry on the next launch.
        log(`[runtime] stale runtime tree ${name} still locked`)
      }
    }
  } catch {
    // Parent missing on first run.
  }
}

function hasStaleRuntimeDirs(hermesHome: string): boolean {
  try {
    const parent = path.dirname(defaultRuntimeRoot(hermesHome))
    const prefix = `${path.basename(defaultRuntimeRoot(hermesHome))}.stale-`
    return fs.readdirSync(parent).some(name => name.startsWith(prefix))
  } catch {
    return false
  }
}

/** Run at Electron startup before any backend is resolved. */
export function reconcileRuntimeWithInstallStamp(options: {
  root: string
  hermesHome: string
  target: ReconcileTarget
  gitBinary?: string | null
  platform?: NodeJS.Platform
  log?: (line: string) => void
}): RuntimeReconcileDecision & { resetPerformed: boolean; leftover?: string } {
  const log = options.log ?? (() => undefined)
  const decision = evaluateRuntimeReconcile({
    root: options.root,
    hermesHome: options.hermesHome,
    target: options.target,
    readHead: root => readRuntimeHead(root, options.gitBinary ?? 'git')
  })
  log(`[runtime] reconcile ${decision.action}: ${decision.reason} (target ${options.target.commit?.slice(0, 12) ?? 'none'})`)

  const staleDirs = hasStaleRuntimeDirs(options.hermesHome)
  // A previous reset can leave Python processes (PM/runtime servers) holding
  // the renamed-aside tree, which then blocks removing it. Stop Savant-owned
  // backend processes BEFORE sweeping stale trees, and before installing.
  if (decision.action !== 'none' || staleDirs) {
    killSavantRuntimeProcesses(options.hermesHome, { platform: options.platform, log })
    sleepSync(500)
    cleanupStaleRuntimeDirs(options.hermesHome, log)
  }

  if (decision.action === 'none') {
    return { ...decision, resetPerformed: false }
  }
  if (decision.action === 'bootstrap') {
    return { ...decision, resetPerformed: false }
  }

  const removal = removeRuntimeDirectory(options.root, { log })
  if (!removal.removed) {
    log(`[runtime] WARNING: could not remove ${options.root}; retaining reset marker for retry`)
    try {
      fs.mkdirSync(options.hermesHome, { recursive: true })
      fs.writeFileSync(runtimeResetMarkerPath(options.hermesHome), '1', 'utf8')
    } catch {
      // Best-effort marker.
    }
  }
  return { ...decision, resetPerformed: removal.removed, leftover: removal.leftover }
}

export function defaultRuntimeRoot(hermesHome: string): string {
  return path.join(hermesHome, 'hermes-agent')
}

/** A stale %USERPROFILE%\.hermes\plugins copy overrides the bundled Savant provider. Move it aside. */
export function neutralizeStaleProviderOverride(
  runtimeRoot: string,
  options: { userPluginsDir?: string; log?: (line: string) => void } = {}
): boolean {
  const log = options.log ?? (() => undefined)
  const source = path.join(runtimeRoot, 'plugins', 'model-providers', 'savant')
  const target = path.join(
    options.userPluginsDir ?? path.join(os.homedir(), '.hermes', 'plugins'),
    'model-providers',
    'savant'
  )
  try {
    if (!fs.existsSync(source) || !fs.existsSync(target)) {
      return false
    }
    const sourceCore = fs.readFileSync(path.join(source, 'savant_core.py'))
    const targetCorePath = path.join(target, 'savant_core.py')
    if (fs.existsSync(targetCorePath) && Buffer.compare(sourceCore, fs.readFileSync(targetCorePath)) === 0) {
      return false
    }
    const stale = `${target}.stale-${Date.now()}`
    fs.renameSync(target, stale)
    log(`[runtime] moved stale user Savant provider override to ${stale}`)
    return true
  } catch (error) {
    log(`[runtime] could not neutralize stale provider override: ${String(error)}`)
    return false
  }
}

export function homeForUser(): string {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Savant', 'home')
}
