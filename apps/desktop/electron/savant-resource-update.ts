/**
 * File-level app updates: the launcher downloads the packaged resources and
 * swaps them in place, instead of handing the person a setup.exe to run.
 *
 * The product promise is that updates arrive by themselves. A setup download is
 * the one path that still ends in "download the installer" — the manual button
 * a failed update falls back to. This module covers the other path: a zip that
 * carries only what a release actually rewrites (app.asar, its unpacked
 * directory, and the install stamp), staged while the app runs and applied by a
 * detached script once every process holding those files is gone.
 *
 * The install lives under %LOCALAPPDATA%\Programs, so the swap needs no
 * elevation; the apply script is plain PowerShell (Expand-Archive/Copy-Item),
 * which every supported Windows ships.
 *
 * Everything here is pure except the two IO entry points: the plan and the
 * apply script are strings, and staging is verified by reading the staged
 * stamp, so the tests can cover the logic without a network or a process exit.
 */

import fs from 'node:fs'
import path from 'node:path'

export interface ResourceUpdateFeed {
  /** Feed origin, e.g. https://savant.subagent.bond/updates */
  base: string
  version: string
}

/** The package a release publishes next to its installer. */
export function resourcePackageUrl(feed: ResourceUpdateFeed): string {
  const base = feed.base.replace(/\/+$/, '')
  return `${base}/Savant-${feed.version}-resources.zip`
}

export interface StagedResourceUpdate {
  /** Directory the zip was extracted into. */
  dir: string
  /** commit the staged install-stamp.json reports. */
  commit: string | null
}

/**
 * Read back what staging produced. A package that extracted without a stamp or
 * without the asar is not an update — refusing here keeps a truncated download
 * from replacing a working install.
 */
export function readStagedResourceUpdate(dir: string): StagedResourceUpdate | null {
  const asar = path.join(dir, 'app.asar')
  const stampPath = path.join(dir, 'install-stamp.json')

  // Electron's fs treats ANY path ending in .asar as its own container: stat
  // reports size 0 and isFile=false for a perfectly good file, so this check
  // could never pass inside the app (node reads the same file as 15 MB).
  // Turn that interpretation off for the duration of the read — the staged
  // file is an update payload, not this app's bundle.
  const processLike = process as { noAsar?: boolean }
  const previousNoAsar = processLike.noAsar
  processLike.noAsar = true

  try {
    if (!fs.existsSync(asar) || fs.statSync(asar).size < 1024) return null
    const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { commit?: unknown }
    if (typeof stamp?.commit !== 'string' || !stamp.commit) return null
    return { dir, commit: stamp.commit }
  } catch {
    return null
  } finally {
    processLike.noAsar = previousNoAsar
  }
}

export interface ApplyScriptArgs {
  /** PID of the running app the script waits for before touching anything. */
  processId: number
  /** Where the zip was extracted. */
  stagedDir: string
  /** Installed resources directory (holds app.asar). */
  resourcesDir: string
  /** Executable to start once the swap landed. */
  exePath: string
  logPath: string
  /** How long to wait for the app to exit before giving up (seconds). */
  timeoutSeconds?: number
}

/**
 * Say exactly what is wrong with a staged package. The bare "incomplete"
 * message cannot tell a locked file from a missing stamp from an extraction
 * that stopped halfway, and each of those needs a different fix.
 */
export function describeStagedProblem(dir: string): string {
  const asar = path.join(dir, 'app.asar')
  const stampPath = path.join(dir, 'install-stamp.json')

  // Same asar-hat as readStagedResourceUpdate: without this the diagnosis
  // itself would report size=0 for a good file and point at the wrong cause.
  const processLike = process as { noAsar?: boolean }
  const previousNoAsar = processLike.noAsar
  processLike.noAsar = true

  try {
    let listing = 'unreadable'
    try {
      listing = fs.readdirSync(dir).join(', ') || 'empty'
    } catch (error) {
      listing = `readdir failed: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`
    }

    let asarState = 'missing'
    try {
      if (fs.existsSync(asar)) asarState = `size=${fs.statSync(asar).size}`
    } catch (error) {
      asarState = `stat failed: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`
    }

    let stampState = 'missing'
    try {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { commit?: unknown }
      stampState = `commit=${typeof stamp.commit}:${String(stamp.commit ?? '').slice(0, 12)}`
    } catch (error) {
      stampState = `read failed: ${(error as Error).message}`
    }

    return `listing=[${listing}] asar=${asarState} stamp=${stampState}`
  } finally {
    processLike.noAsar = previousNoAsar
  }
}

/**
 * Read staging back with retries.
 *
 * The package lands milliseconds earlier: Windows Search/Defender still hold
 * the fresh files, so the first stat can throw a sharing violation and report
 * a complete package as incomplete. A handful of attempts over a few seconds
 * is the difference between a swap and a silent fall back to the installer.
 */
export async function waitForStagedResourceUpdate(
  dir: string,
  // A cold Defender/scan pass over the unpacked tree runs well past five
  // seconds; sixty keeps the wait inside a single update window.
  attempts = 30,
  delayMs = 2_000,
  read: (dir: string) => StagedResourceUpdate | null = readStagedResourceUpdate
): Promise<StagedResourceUpdate | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const staged = read(dir)
    if (staged) return staged
    if (attempt < attempts - 1) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }

  return null
}

/**
 * The detached swap: wait for the app to let go, copy the staged files over the
 * installed ones, start the app again.
 *
 * Written as one self-contained script because it outlives the process that
 * spawned it — there is no Electron left to run this logic. It logs every step
 * to `logPath` (the same file on every attempt) so a swap that fails mid-copy
 * can be diagnosed after the fact instead of leaving a half-updated install
 * unexplained.
 */
export function buildApplyScript(args: ApplyScriptArgs): string {
  const timeout = args.timeoutSeconds ?? 300
  return [
    // Every failure must end in a relaunch: a swap that dies silently leaves
    // the user on the old build with no retry, because the retry only exists
    // in the next start of the app this script failed to restart.
    'function Fail([string]$m) {',
    // Log may not exist yet when the trap fires, so the failure line writes
    // straight to the file and swallows its own errors — a reporter that can
    // throw would re-enter the trap forever.
    '  try { [IO.File]::AppendAllText($log, ("{0} apply failed: {1}`n" -f (Get-Date -Format o), $m)) } catch {}',
    `  try { Start-Process -FilePath ${psString(args.exePath)} } catch {}`,
    '  try { schtasks /delete /tn ' + APPLY_TASK_NAME + ' /f *> $null } catch {}',
    '  exit 1',
    '}',
    'trap { Fail ($_.Exception.Message); break }',
    '$ErrorActionPreference = \'Stop\'',
    `$log = ${psString(args.logPath)}`,
    'function Log([string]$m) { try { [IO.File]::AppendAllText($log, ("{0} {1}`n" -f (Get-Date -Format o), $m)) } catch {} }',
    // A copy that fails on permissions is retried once with elevation: an
    // install under Program Files is not writable by the user, and asking for
    // UAC beats leaving the old bundle in place. Files held open by another
    // process stay held, so only access-denied errors are worth asking about.
    `function Copy-Checked([string]$src, [string]$dst, [switch]$Recurse) {`,
    `  try {`,
    `    if ($Recurse) { Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force }`,
    `    else { Copy-Item -LiteralPath $src -Destination $dst -Force }`,
    `    return`,
    `  } catch {`,
    `    $why = $_.Exception.Message`,
    `    if ($why -notmatch 'Access is denied|UnauthorizedAccess') { throw $why }`,
    `    Log ("permission copy failed, asking for elevation: " + $why)`,
    `    $flag = ''`,
    `    if ($Recurse) { $flag = ' -Recurse' }`,
    `    $inner = 'Copy-Item -LiteralPath ''' + $src + ''' -Destination ''' + $dst + '''' + $flag + ' -Force'`,
    `    Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-Command',$inner)`,
    `    if (-not (Test-Path $dst)) { throw ("elevated copy produced no output: " + $dst) }`,
    `    Log "elevated copy ok"`,
    `  }`,
    `}`, 
    'Log "apply start pid=' + args.processId + '"',
    // Wait for the launcher itself, then for every child still holding the
    // asar: Electron helper processes outlive the main PID by a moment, and
    // copying over one still open fails with a sharing violation.
    `$deadline = (Get-Date).AddSeconds(${timeout})`,
    'while ((Get-Process -Id ' + args.processId + ' -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }',
    'function Test-AsarFree([string]$p) { try { $f = [IO.File]::Open($p, \'Open\', \'ReadWrite\', \'None\'); $f.Close(); return $true } catch { return $false } }',
    `$target = ${psString(path.join(args.resourcesDir, 'app.asar'))}`,
    '$waited = 0',
    'while (-not (Test-AsarFree $target) -and $waited -lt 30) { Start-Sleep -Seconds 1; $waited++ }',
    'Log ("asar free after " + $waited + "s")',
    // Stage the swap in the install directory first: a copy that fails part-way
    // through must not leave the installed asar truncated.
    `$staged = ${psString(args.stagedDir)}`,
    `$res = ${psString(args.resourcesDir)}`,
    '$oldUnpacked = Join-Path $res \'app.asar.unpacked\'',
    '$newUnpacked = Join-Path $staged \'app.asar.unpacked\'',
    // Unpacked first, and the old tree is kept as `.old` until the new copy
    // landed: deleting it up front left an asar with no chunks whenever a copy
    // died mid-way, and the app then refused to start.
    `$retired = $oldUnpacked + '.old'`,
    `if (Test-Path $newUnpacked) {`,
    `  if (Test-Path $retired) { Remove-Item -LiteralPath $retired -Recurse -Force -ErrorAction SilentlyContinue }`,
    `  if (Test-Path $oldUnpacked) { Move-Item -LiteralPath $oldUnpacked -Destination $retired -Force }`,
    `  try {`,
    `    Copy-Checked -Src $newUnpacked -Dst $res -Recurse`,
    `  } catch {`,
    `    if (Test-Path $retired) {`,
    `      if (Test-Path $oldUnpacked) { Remove-Item -LiteralPath $oldUnpacked -Recurse -Force -ErrorAction SilentlyContinue }`,
    `      Move-Item -LiteralPath $retired -Destination $oldUnpacked -Force`,
    `    }`,
    `    throw $_`,
    `  }`,
    `  if (Test-Path $retired) { Remove-Item -LiteralPath $retired -Recurse -Force -ErrorAction SilentlyContinue }`,
    `}`,
    // The asar names the chunks in unpacked, so it goes after them; the stamp
    // is last because the boot swap guard trusts it as the "new bundle" mark.
    `Copy-Checked -Src (Join-Path $staged 'app.asar') -Dst $target`,
    `Copy-Checked -Src (Join-Path $staged 'install-stamp.json') -Dst (Join-Path $res 'install-stamp.json')`,
    // Prove the swap landed: the installed stamp must name the staged commit,
    // and the installed asar must be the staged size. A silent mismatch is the
    // "updated but still on the old build" report this script used to leave.
    `$expected = ''`,
    `try { $expected = (Get-Content -Raw -LiteralPath (Join-Path $staged 'install-stamp.json') | ConvertFrom-Json).commit } catch {}`,
    `$actual = ''`,
    `try { $actual = (Get-Content -Raw -LiteralPath (Join-Path $res 'install-stamp.json') | ConvertFrom-Json).commit } catch {}`,
    `if ($expected -and ($actual -ne $expected)) { throw ("stamp mismatch after swap: " + $actual + " != " + $expected) }`,
    `$srcSize = (Get-Item -LiteralPath (Join-Path $staged 'app.asar')).Length`,
    `$dstSize = (Get-Item -LiteralPath $target).Length`,
    `if ($srcSize -ne $dstSize) { throw ("asar size mismatch after swap: " + $dstSize + " != " + $srcSize) }`,
    'Log ("files swapped; verified commit " + $actual)',
    'Log "files swapped"',
    // Hand back to the launcher; the boot bundle-swap guard notices the new
    // stamp and relaunches into it if this start races anything.
    `Start-Process -FilePath ${psString(args.exePath)}`,
    'Log "relaunched"',
    // The task exists only to keep this script outside the app's job object;
    // once the swap landed there is nothing left for it to do.
    `schtasks /delete /tn ${APPLY_TASK_NAME} /f *> $null`,
    'exit 0'
  ].join('\r\n')
}

/**
 * The command line a scheduled task runs for the swap.
 *
 * The apply script cannot be spawned directly: Chromium puts child processes
 * in a job that kills them when the app exits, and the script's whole job is
 * to outlive the app. A task runs outside that job, so the swap survives.
 *
 * Paths are quoted only when they contain spaces — schtasks keeps the rest
 * verbatim, and extra quotes would land inside the stored command.
 */
export function buildApplyTaskCommand(args: {
  powershellPath: string
  scriptPath: string
}): string {
  const quote = (value: string) => (/\s/.test(value) ? `"${value}"` : value)
  return [
    quote(args.powershellPath),
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    quote(args.scriptPath)
  ].join(' ')
}

/** The task name the swap registers; one update at a time, so a fixed name is fine. */
export const APPLY_TASK_NAME = 'SavantResourceApply'

/** Quote a path for PowerShell single-quoted literals (the only quoting we need). */
function psString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}
