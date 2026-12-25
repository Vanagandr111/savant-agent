/**
 * Self-check for the updater E2E helpers (`update-server.ts`, `fixtures.ts`,
 * `lock-holder.ts`). Not a product test: it proves the harness itself behaves —
 * 206 on Range, a real throttle, a real mid-body cut, corrupt bytes with a valid
 * HTTP response, and a lock holder that is a genuine separate process.
 *
 * Run from apps/desktop:
 *   ./node_modules/.bin/vitest run --config ../../tests/e2e/vitest.config.mts
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { corruptBytes, parseRangeHeader, startUpdateServer } from './update-server'
import type { UpdateServer, UpdateServerOptions } from './update-server'
import { createSavantInstall, deterministicBytes, flipBytes, sha256Bytes, sha256File, waitFor } from './fixtures'

const here = path.dirname(fileURLToPath(import.meta.url))
const HOLDER_SCRIPT = path.join(here, 'lock-holder.ts')

type RawResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  /** True when the response never reached a clean `end`. */
  aborted: boolean
  error: string | null
}

/** A GET that reports HOW the response ended, not just its bytes. */
function rawGet(
  url: string,
  headers: Record<string, string> = {},
  opts: { timeoutMs?: number } = {}
): Promise<RawResponse> {
  return new Promise<RawResponse>(resolve => {
    let timer: NodeJS.Timeout | null = null
    const request = http.get(url, { headers }, response => {
      const chunks: Buffer[] = []
      let settled = false
      const finish = (aborted: boolean, error: string | null): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
          aborted,
          error
        })
      }
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => finish(false, null))
      response.on('aborted', () => finish(true, 'aborted'))
      response.on('error', (error: Error) => finish(true, error.message))
      response.on('close', () => finish(true, 'close-before-end'))
    })
    request.on('error', (error: Error) => {
      if (timer) clearTimeout(timer)
      resolve({ status: 0, headers: {}, body: Buffer.alloc(0), aborted: true, error: error.message })
    })
    if (opts.timeoutMs !== undefined) {
      // A stalled server never ends the response, so the client must give up on
      // its own — the same thing the product's stall timer does.
      timer = setTimeout(() => request.destroy(), opts.timeoutMs)
    }
  })
}

async function withServer<T>(options: UpdateServerOptions, body: (server: UpdateServer) => Promise<T>): Promise<T> {
  const server = await startUpdateServer(options)
  try {
    return await body(server)
  } finally {
    await server.close()
  }
}

describe('update-server: artifact delivery', () => {
  const artifact = deterministicBytes(8 * 1024, 'self-check-artifact')
  const expected = sha256Bytes(artifact)

  it('serves the whole artifact with 200 and logs the request', async () => {
    await withServer({ artifact }, async server => {
      const response = await rawGet(server.artifactUrl)
      expect(response.aborted).toBe(false)
      expect(response.status).toBe(200)
      expect(Number(response.headers['content-length'])).toBe(artifact.length)
      expect(response.headers['accept-ranges']).toBe('bytes')
      expect(sha256Bytes(response.body)).toBe(expected)

      const entry = server.requests[0]!
      expect(entry.method).toBe('GET')
      expect(entry.path).toBe('/artifact.bin')
      expect(entry.rangeHeader).toBeNull()
      expect(entry.status).toBe(200)
      expect(entry.bytesSent).toBe(artifact.length)
      expect(entry.aborted).toBe(false)
    })
  })

  it('answers 206 + Content-Range on a Range request and the pieces reassemble byte-exactly', async () => {
    await withServer({ artifact }, async server => {
      const head = await rawGet(server.artifactUrl)
      const first = await rawGet(server.artifactUrl, { range: 'bytes=0-2999' })
      const tail = await rawGet(server.artifactUrl, { range: 'bytes=3000-' })

      expect(first.status).toBe(206)
      expect(first.headers['content-range']).toBe(`bytes 0-2999/${artifact.length}`)
      expect(first.body.length).toBe(3000)
      expect(tail.status).toBe(206)
      expect(tail.headers['content-range']).toBe(`bytes 3000-${artifact.length - 1}/${artifact.length}`)
      expect(Number(tail.headers['content-length'])).toBe(artifact.length - 3000)

      const rejoined = Buffer.concat([first.body, tail.body])
      expect(sha256Bytes(rejoined)).toBe(expected)
      expect(sha256Bytes(rejoined)).toBe(sha256Bytes(head.body))

      // The log is what a resume assertion reads: the client really asked from
      // an offset instead of re-downloading from zero.
      expect(server.requests.map(entry => entry.rangeHeader)).toEqual([null, 'bytes=0-2999', 'bytes=3000-'])
      expect(server.requests.every(entry => !entry.aborted)).toBe(true)
    })
  })

  it('answers 416 when the range starts past the end', async () => {
    await withServer({ artifact }, async server => {
      const response = await rawGet(server.artifactUrl, { range: `bytes=${artifact.length + 10}-` })
      expect(response.status).toBe(416)
      expect(response.headers['content-range']).toBe(`bytes */${artifact.length}`)
      expect(response.body.length).toBe(0)
    })
  })

  it('answers 200 with the full body when Range is ignored (breaking-negative)', async () => {
    await withServer({ artifact, ignoreRange: true }, async server => {
      const response = await rawGet(server.artifactUrl, { range: 'bytes=4000-' })
      // The client must treat these bytes as a restart from zero, not as a
      // resume at 4000: 200, no Content-Range, whole payload.
      expect(response.status).toBe(200)
      expect(response.headers['content-range']).toBeUndefined()
      expect(response.headers['accept-ranges']).toBe('none')
      expect(response.body.length).toBe(artifact.length)
      expect(sha256Bytes(response.body)).toBe(expected)
      expect(server.requests[0]!.status).toBe(200)
    })
  })

  it('honours If-Range: a stale validator forces a 200 full body, a matching one keeps 206', async () => {
    const etag = '"v1"'
    await withServer({ artifact, etag }, async server => {
      const stale = await rawGet(server.artifactUrl, { range: 'bytes=100-', 'if-range': '"v0"' })
      expect(stale.status).toBe(200)
      expect(stale.body.length).toBe(artifact.length)

      const fresh = await rawGet(server.artifactUrl, { range: 'bytes=100-', 'if-range': etag })
      expect(fresh.status).toBe(206)
      expect(fresh.headers.etag).toBe(etag)
      expect(fresh.body.length).toBe(artifact.length - 100)
    })
  })
})

describe('update-server: failure modes', () => {
  const artifact = deterministicBytes(8 * 1024, 'self-check-failure-artifact')

  it('cuts the connection mid-body the configured number of times, then serves normally', async () => {
    await withServer({ artifact, dropAfterBytes: 1000, dropCount: 2, resetMode: 'fin' }, async server => {
      const first = await rawGet(server.artifactUrl)
      const second = await rawGet(server.artifactUrl, { range: 'bytes=1000-' })
      const third = await rawGet(server.artifactUrl, { range: 'bytes=1000-' })

      expect(first.aborted).toBe(true)
      expect(first.body.length).toBe(1000)
      expect(second.aborted).toBe(true)
      expect(second.body.length).toBe(1000)
      expect(server.dropsRemaining).toBe(0)

      // Third time lucky: a clean, complete response.
      expect(third.aborted).toBe(false)
      expect(third.body.length).toBe(artifact.length - 1000)

      const log = server.requests
      expect(log.length).toBe(3)
      expect(log.map(entry => entry.aborted)).toEqual([true, true, false])
      expect(log.map(entry => entry.bytesSent)).toEqual([1000, 1000, artifact.length - 1000])
    })
  })

  it('re-arms drops with configure() and can reset the request log', async () => {
    await withServer({ artifact, dropAfterBytes: 500, dropCount: 1, resetMode: 'fin' }, async server => {
      expect((await rawGet(server.artifactUrl)).aborted).toBe(true)
      expect(server.dropsRemaining).toBe(0)
      server.configure({ dropCount: 1 })
      expect(server.dropsRemaining).toBe(1)
      expect((await rawGet(server.artifactUrl)).aborted).toBe(true)
      server.clearRequests()
      expect(server.requests.length).toBe(0)
    })
  })

  it('cuts with RST as well (connection dies without a clean end)', async () => {
    await withServer({ artifact, dropAfterBytes: 512, dropCount: 1 }, async server => {
      // Default resetMode is 'rst': ResetAndDestroy, so the client must not see
      // a clean end. How many bytes survive an RST is kernel-dependent, so only
      // "incomplete" is asserted here.
      const response = await rawGet(server.artifactUrl)
      expect(response.aborted).toBe(true)
      expect(response.body.length).toBeLessThanOrEqual(512)
      expect(server.dropsRemaining).toBe(0)
    })
  })

  it('throttles the transfer rate', async () => {
    const slowArtifact = deterministicBytes(6 * 1024, 'self-check-throttle')
    const throttleBps = 4096
    await withServer({ artifact: slowArtifact, throttleBps, chunkBytes: 512 }, async server => {
      const startedAt = Date.now()
      const response = await rawGet(server.artifactUrl)
      const elapsedMs = Date.now() - startedAt

      expect(response.aborted).toBe(false)
      expect(sha256Bytes(response.body)).toBe(sha256Bytes(slowArtifact))

      const measuredBps = (response.body.length / elapsedMs) * 1000
      // 6 KB at 4 KB/s cannot finish faster than ~1.4 s; the lower bound is
      // what proves the pacing is real, the upper bound catches a runaway.
      expect(elapsedMs).toBeGreaterThan(1_000)
      expect(measuredBps).toBeLessThan(throttleBps * 1.5)
    })
  }, 30_000)

  it('serves corrupted bytes: valid HTTP, wrong SHA-256', async () => {
    await withServer({ artifact, corrupt: { offset: 200, length: 4 } }, async server => {
      const response = await rawGet(server.artifactUrl)
      expect(response.aborted).toBe(false)
      expect(response.status).toBe(200)
      expect(Number(response.headers['content-length'])).toBe(artifact.length)

      const digest = sha256Bytes(response.body)
      expect(digest).not.toBe(sha256Bytes(artifact))

      // Exactly the four requested bytes differ, so the failure is attributable.
      const differing: number[] = []
      for (let i = 0; i < artifact.length; i += 1) {
        if (response.body[i] !== artifact[i]) differing.push(i)
      }
      expect(differing).toEqual([200, 201, 202, 203])

      // The same corruption is visible through a ranged request.
      const ranged = await rawGet(server.artifactUrl, { range: 'bytes=200-203' })
      expect(ranged.status).toBe(206)
      expect(sha256Bytes(ranged.body)).toBe(sha256Bytes(response.body.subarray(200, 204)))
    })
  })

  it('can stall after headers so a client stall-timer has something to hit', async () => {
    await withServer({ artifact, silentAfterHeaders: true }, async server => {
      // Headers arrive, the body never does: the client has to time out on its
      // own, which is exactly the state the downloader's stall timer exists for.
      const response = await rawGet(server.artifactUrl, {}, { timeoutMs: 400 })
      expect(response.status).toBe(200)
      expect(response.aborted).toBe(true)
      expect(response.body.length).toBe(0)
      expect(Number(response.headers['content-length'])).toBe(artifact.length)
      expect(server.requests[0]!.status).toBe(200)
      expect(server.requests[0]!.bytesSent).toBe(0)
    })
  }, 20_000)

  it('serves arbitrary text routes: truncated JSON, HTML error page, an HTTP status', async () => {
    await withServer(
      {
        artifact,
        routes: {
          '/feed/latest.json': { body: '{"version":"1.0.66","artifa', contentType: 'application/json' },
          '/error.html': { body: '<html><body>502 Bad Gateway</body></html>', contentType: 'text/html; charset=utf-8' },
          '/gateway/timeout': { status: 504, body: 'gateway timeout' },
          '/feed/latest.json.500': { status: 500, body: '{"error":"boom"}', contentType: 'application/json' }
        }
      },
      async server => {
        const truncated = await rawGet(`${server.url}/feed/latest.json`)
        expect(truncated.status).toBe(200)
        expect(truncated.headers['content-type']).toBe('application/json')
        expect(truncated.body.length).toBeGreaterThan(0)

        const html = await rawGet(`${server.url}/error.html`)
        expect(html.status).toBe(200)
        expect(html.headers['content-type']).toBe('text/html; charset=utf-8')

        const gateway = await rawGet(`${server.url}/gateway/timeout`)
        expect(gateway.status).toBe(504)

        const serverError = await rawGet(`${server.url}/feed/latest.json.500`)
        expect(serverError.status).toBe(500)

        const missing = await rawGet(`${server.url}/nowhere`)
        expect(missing.status).toBe(404)
      }
    )
  })

  it('keeps /health answering regardless of the failure knobs', async () => {
    await withServer({ artifact, corrupt: { offset: 0 }, ignoreRange: true, dropCount: 3, dropAfterBytes: 1 }, async server => {
      const health = await rawGet(`${server.url}/health`)
      expect(health.status).toBe(200)
      expect(health.headers['content-type']).toBe('application/json')
      const body = JSON.parse(health.body.toString('utf8')) as { ok: boolean; dropsRemaining: number }
      expect(body.ok).toBe(true)
      expect(body.dropsRemaining).toBe(3)
    })
  })
})

describe('update-server: pure helpers', () => {
  it('parseRangeHeader covers the forms the downloader sends', () => {
    expect(parseRangeHeader('bytes=100-', 1000)).toEqual({ start: 100, end: 999 })
    expect(parseRangeHeader('bytes=0-0', 1000)).toEqual({ start: 0, end: 0 })
    expect(parseRangeHeader('bytes=-100', 1000)).toEqual({ start: 900, end: 999 })
    expect(parseRangeHeader('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 })
    expect(parseRangeHeader('bytes=1000-', 1000)).toBe('unsatisfiable')
    expect(parseRangeHeader('bytes=-0', 1000)).toBe('unsatisfiable')
    expect(parseRangeHeader('bytes=0-', 0)).toBe('unsatisfiable')
    expect(parseRangeHeader(undefined, 1000)).toBeNull()
    expect(parseRangeHeader('items=0-10', 1000)).toBeNull()
  })

  it('corruptBytes does not mutate its input', () => {
    const original = deterministicBytes(256, 'pure')
    const copy = Buffer.from(original)
    const corrupted = corruptBytes(original, { offset: 10, length: 3, xor: 0x0f })
    expect(Buffer.compare(original, copy)).toBe(0)
    expect(sha256Bytes(corrupted)).not.toBe(sha256Bytes(original))
    expect(corrupted[9]).toBe(original[9])
    expect(corrupted[10]).toBe(original[10]! ^ 0x0f)
    expect(corrupted[13]).toBe(original[13])
  })
})

describe('fixtures', () => {
  it('deterministicBytes is reproducible per seed and differs across seeds', () => {
    const a = deterministicBytes(4096, 'seed-a')
    const b = deterministicBytes(4096, 'seed-a')
    const c = deterministicBytes(4096, 'seed-b')
    expect(a.length).toBe(4096)
    expect(Buffer.compare(a, b)).toBe(0)
    expect(sha256Bytes(a)).not.toBe(sha256Bytes(c))
    // Not a degenerate all-zero / repeating buffer.
    expect(new Set(a.subarray(0, 64)).size).toBeGreaterThan(16)
  })

  it('flipBytes changes the digest and nothing else', () => {
    const bytes = deterministicBytes(1024, 'flip')
    const flipped = flipBytes(bytes, 512, 1)
    expect(flipped.length).toBe(bytes.length)
    expect(sha256Bytes(flipped)).not.toBe(sha256Bytes(bytes))
    expect(flipped[511]).toBe(bytes[511])
    expect(flipped[513]).toBe(bytes[513])
  })

  it('createSavantInstall lays out a fake install and cleans it up', async () => {
    const install = await createSavantInstall()
    try {
      for (const target of [
        install.paths.root,
        install.paths.appAsar,
        install.paths.appAsarUnpacked,
        install.paths.runtime,
        install.paths.configYaml,
        install.paths.envFile,
        install.paths.stateDb,
        install.paths.atlas,
        install.paths.skills,
        install.paths.downloads
      ]) {
        expect(fs.existsSync(target)).toBe(true)
      }

      expect(install.read('config.yaml')).toContain('model:')
      expect(install.read('.env')).toContain('HERMES_API_KEY=')
      expect(fs.readFileSync(install.paths.stateDb).subarray(0, 15).toString('utf8')).toBe('SQLite format 3')
      expect(install.read('atlas/index.json')).toBe('{"entries":[]}\n')

      // The digest helper agrees with the in-memory one.
      expect(await sha256File(install.paths.appAsar)).toBe(sha256Bytes(deterministicBytes(4096, 'app-asar-v1')))

      install.write('atlas/extra.json', '{"entries":[1]}\n')
      expect(install.exists('atlas/extra.json')).toBe(true)

      const { outerDir } = install
      await install.cleanup()
      expect(fs.existsSync(outerDir)).toBe(false)
      // Cleanup is idempotent.
      await install.cleanup()
    } finally {
      await install.cleanup()
    }
  })
})

describe('lock-holder', () => {
  type Holder = {
    child: ChildProcess
    pid: number
    pidfile: string
    exitFile: string
    stdout: () => string
    waitExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  }

  async function startHolder(args: string[], ipc = false): Promise<Holder> {
    const child = spawn(process.execPath, [HOLDER_SCRIPT, ...args], {
      stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })

    const ready = await waitFor(
      () => (/\"event\":\"ready\"/.test(stdout) ? stdout : ''),
      { timeoutMs: 15_000, label: `lock-holder ready (stderr: ${stderr})` }
    )
    const line = ready.split('\n').find(entry => entry.includes('"event":"ready"'))!
    const parsed = JSON.parse(line) as { pid: number; pidfile: string; exitFile: string }

    return {
      child,
      pid: parsed.pid,
      pidfile: parsed.pidfile,
      exitFile: parsed.exitFile,
      stdout: () => stdout,
      waitExit: (timeoutMs = 10_000) =>
        Promise.race([
          exited,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`lock-holder did not exit within ${timeoutMs}ms`)), timeoutMs)
          )
        ])
    }
  }

  it('holds the file open as a real process and stops gracefully on the trigger file', async () => {
    const install = await createSavantInstall()
    try {
      const holder = await startHolder([
        install.paths.configYaml,
        '--pidfile',
        install.paths.installLock,
        '--heartbeat-ms',
        '200',
        '--timeout-ms',
        '30000'
      ])

      // Alive and identifiable: `process.kill(pid, 0)` is exactly how
      // install-state.ts decides a lock holder still exists.
      expect(() => process.kill(holder.pid, 0)).not.toThrow()

      const record = JSON.parse(fs.readFileSync(holder.pidfile, 'utf8')) as {
        pid: number
        startTime: number
        heartbeatAt: number
        phase: string
      }
      expect(record.pid).toBe(holder.pid)
      expect(record.phase).toBe('installing')

      // The heartbeat really ticks, so a staleness test has a live baseline.
      const firstBeat = record.heartbeatAt
      await waitFor(() => {
        const current = JSON.parse(fs.readFileSync(holder.pidfile, 'utf8')) as { heartbeatAt: number }
        return current.heartbeatAt > firstBeat
      }, { timeoutMs: 5_000, label: 'heartbeat advance' })

      // Trigger file → graceful release.
      fs.writeFileSync(holder.exitFile, '')
      const exit = await holder.waitExit()
      expect(exit.code).toBe(0)
      expect(holder.stdout()).toContain('"event":"released"')
      expect(fs.existsSync(holder.pidfile)).toBe(false)
      expect(() => process.kill(holder.pid, 0)).toThrow()
    } finally {
      await install.cleanup()
    }
  }, 30_000)

  it('stops gracefully on an IPC message', async () => {
    const install = await createSavantInstall()
    try {
      const holder = await startHolder([install.paths.configYaml, '--pidfile', install.paths.installLock], true)
      holder.child.send('exit')
      const exit = await holder.waitExit()
      expect(exit.code).toBe(0)
      expect(holder.stdout()).toContain('"event":"released"')
    } finally {
      await install.cleanup()
    }
  }, 30_000)

  it('is killable by pid — though on Windows the graceful path does not run', async () => {
    const install = await createSavantInstall()
    try {
      const holder = await startHolder([install.paths.configYaml, '--pidfile', install.paths.installLock])
      // Documented Windows behaviour: TerminateProcess, no JS handler, no exit 0.
      // On POSIX the SIGTERM handler runs and the code IS 0.
      process.kill(holder.pid, 'SIGTERM')
      const exit = await holder.waitExit()
      if (process.platform === 'win32') {
        expect(holder.stdout()).not.toContain('"event":"released"')
      } else {
        expect(exit.code).toBe(0)
      }
      expect(() => process.kill(holder.pid, 0)).toThrow()
    } finally {
      await install.cleanup()
    }
  }, 30_000)

  it('exits cleanly when its timeout expires', async () => {
    const install = await createSavantInstall()
    try {
      const holder = await startHolder([
        install.paths.configYaml,
        '--pidfile',
        install.paths.installLock,
        '--timeout-ms',
        '400',
        '--heartbeat-ms',
        '0'
      ])
      const exit = await holder.waitExit()
      expect(exit.code).toBe(0)
      expect(holder.stdout()).toContain('"timeout"')
    } finally {
      await install.cleanup()
    }
  }, 30_000)
})
