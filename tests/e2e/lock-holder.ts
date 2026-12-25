/**
 * lock-holder.ts — a separate process that holds a file open and keeps a lock record alive.
 *
 * Why this exists: the installer/updater tests need a lock that is held by a
 * *real* other process. An in-test fake (writing install.lock from the same
 * process) proves nothing about pid liveness, and `install-state.ts` decides
 * `lockIsLive` from pid-exists AND a fresh heartbeat — both of which need a
 * process that genuinely exists and genuinely keeps ticking.
 *
 * Run it as:
 *   node tests/e2e/lock-holder.ts <file> [options]
 *
 * Options:
 *   --pidfile <path>      Where to write the holder record (JSON by default).
 *                         Defaults to `<file>.holder`. If you pass the product's
 *                         `install.lock`, the record shape below IS an InstallLock.
 *   --pid-format json|plain   json (default) writes {pid, startTime, heartbeatAt,
 *                         phase, file}; plain writes just the pid digits.
 *   --phase <text>        Lock phase label written into the record ("installing").
 *   --hold-mode r+|a      Open mode for the held file. Defaults to `r+`.
 *   --timeout-ms <n>      Give up and exit cleanly after this long (default 60000).
 *   --heartbeat-ms <n>    Refresh `heartbeatAt` in the pid file this often
 *                         (default 1000; 0 = never).
 *   --exit-file <path>    Trigger file: its APPEARANCE ends the hold.
 *                         Defaults to `<pidfile>.exit`.
 *   --poll-ms <n>         Trigger-file poll interval (default 100).
 *
 * Three ways to end the hold (the test picks whichever the platform honours):
 *   1. Signal — `process.kill(pid, 'SIGTERM' | 'SIGINT')` on POSIX, or Ctrl-C
 *      on any platform. Handled gracefully: handle closed, exit code 0.
 *   2. Trigger file — create the `--exit-file` path. Polled, portable, and the
 *      only channel that works while the holder is spawned with plain stdio.
 *   3. IPC message — spawn with `stdio: ['ignore','pipe','pipe','ipc']` and
 *      `child.send('exit')` / `child.send({ event: 'exit' })`.
 * A plain `--timeout-ms` expiry is the safety net so a leaked holder can never
 * outlive the test run.
 *
 * WINDOWS CAVEAT (why 2 and 3 exist): `process.kill(pid, 'SIGTERM')` on Windows
 * calls TerminateProcess — the child dies at once and NONE of its JS runs, so
 * the signal handler never fires, the file handle is released by the kernel,
 * and the exit code is not 0. Use the trigger file or IPC for a graceful stop.
 *
 * stdout is a line-oriented JSON event stream (`ready`, `heartbeat`, `released`)
 * so a test can synchronise on readiness instead of sleeping.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

type PidFormat = 'json' | 'plain'

type Args = {
  file: string
  pidfile: string
  pidFormat: PidFormat
  phase: string
  holdMode: 'r+' | 'a'
  timeoutMs: number
  heartbeatMs: number
  exitFile: string
  pollMs: number
}

function fail(message: string): never {
  process.stderr.write(`${JSON.stringify({ event: 'error', message })}\n`)
  process.exit(2)
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = []
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      flags.set(token.slice(2, eq), token.slice(eq + 1))
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags.set(key, 'true')
      continue
    }
    flags.set(key, next)
    i += 1
  }

  const file = positional[0]
  if (!file) fail('usage: lock-holder <file> [--pidfile <path>] [--timeout-ms <n>] ...')
  const resolvedFile = path.resolve(file)

  const holdModeRaw = flags.get('hold-mode') ?? 'r+'
  if (holdModeRaw !== 'r+' && holdModeRaw !== 'a') fail(`unsupported --hold-mode ${holdModeRaw}`)
  const pidFormatRaw = flags.get('pid-format') ?? 'json'
  if (pidFormatRaw !== 'json' && pidFormatRaw !== 'plain') fail(`unsupported --pid-format ${pidFormatRaw}`)

  const pidfile = path.resolve(flags.get('pidfile') ?? `${resolvedFile}.holder`)
  const exitFile = path.resolve(flags.get('exit-file') ?? `${pidfile}.exit`)

  return {
    file: resolvedFile,
    pidfile,
    pidFormat: pidFormatRaw,
    phase: flags.get('phase') ?? 'installing',
    holdMode: holdModeRaw,
    timeoutMs: Number(flags.get('timeout-ms') ?? 60_000),
    heartbeatMs: Number(flags.get('heartbeat-ms') ?? 1_000),
    exitFile,
    pollMs: Math.max(10, Number(flags.get('poll-ms') ?? 100))
  }
}

function emit(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`)
}

/** Atomic write: tmp + rename, the same discipline the product's state files use. */
async function writePidfile(args: Args, startedAt: number): Promise<void> {
  await fsp.mkdir(path.dirname(args.pidfile), { recursive: true })
  const payload =
    args.pidFormat === 'plain'
      ? String(process.pid)
      : JSON.stringify({
          // The product's InstallLock shape, so this record can be pointed at
          // `install.lock` and still mean "a live holder owns this home".
          pid: process.pid,
          startTime: startedAt,
          heartbeatAt: Date.now(),
          phase: args.phase,
          file: args.file
        })
  const tmp = `${args.pidfile}.${process.pid}.tmp`
  await fsp.writeFile(tmp, payload, 'utf8')
  await fsp.rename(tmp, args.pidfile)
}

async function openHeldFile(args: Args): Promise<fsp.FileHandle> {
  try {
    return await fsp.open(args.file, args.holdMode)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw error
    // `r+` needs an existing file; create it, then take the same handle.
    await fsp.mkdir(path.dirname(args.file), { recursive: true })
    await fsp.writeFile(args.file, '')
    return await fsp.open(args.file, args.holdMode)
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()

  const handle = await openHeldFile(args)
  await writePidfile(args, startedAt)

  let exiting = false
  const timers: NodeJS.Timeout[] = []
  let poll: NodeJS.Timeout | null = null

  const gracefulExit = async (reason: string): Promise<void> => {
    if (exiting) return
    exiting = true
    for (const timer of timers) clearInterval(timer)
    if (poll) clearInterval(poll)
    try {
      await handle.close()
    } catch {
      /* closing is best effort; the kernel releases it either way */
    }
    try {
      fs.rmSync(args.pidfile, { force: true })
      fs.rmSync(args.exitFile, { force: true })
    } catch {
      /* best effort */
    }
    emit('released', { reason, pid: process.pid })
    // Nothing left to wait for: a clear exit code is the contract.
    process.exit(0)
  }

  if (args.heartbeatMs > 0) {
    timers.push(
      setInterval(() => {
        if (exiting) return
        void writePidfile(args, startedAt)
          .then(() => emit('heartbeat', { pid: process.pid }))
          .catch(() => {
            /* a failed heartbeat is visible through the stale timestamp */
          })
      }, args.heartbeatMs)
    )
  }

  if (Number.isFinite(args.timeoutMs) && args.timeoutMs > 0) {
    timers.push(setTimeout(() => void gracefulExit('timeout'), args.timeoutMs))
  }

  poll = setInterval(() => {
    if (exiting) return
    try {
      if (fs.existsSync(args.exitFile)) void gracefulExit('exit-file')
    } catch {
      /* ignore transient fs errors, the next tick retries */
    }
  }, args.pollMs)

  // Channel 1: signals. Honoured on POSIX and on Ctrl-C anywhere; on Windows a
  // `process.kill(pid, 'SIGTERM')` from another process does NOT reach this.
  process.on('SIGTERM', () => void gracefulExit('SIGTERM'))
  process.on('SIGINT', () => void gracefulExit('SIGINT'))
  process.on('SIGHUP', () => void gracefulExit('SIGHUP'))

  // Channel 3: IPC message (`child.send('exit')`).
  process.on('message', message => {
    if (message === 'exit' || (typeof message === 'object' && message !== null && 'event' in message)) {
      void gracefulExit('ipc')
    }
  })

  process.on('uncaughtException', error => {
    emit('failed', { reason: error.message })
    process.exit(1)
  })

  emit('ready', {
    pid: process.pid,
    file: args.file,
    pidfile: args.pidfile,
    exitFile: args.exitFile,
    holdMode: args.holdMode,
    timeoutMs: args.timeoutMs,
    heartbeatMs: args.heartbeatMs
  })
}

void main()
