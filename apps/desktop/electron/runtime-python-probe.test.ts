import os from 'node:os'
import path from 'node:path'

import { describe, expect, test } from 'vitest'

import { probeRuntimePython, runtimePythonPath } from './runtime-python-probe'

describe('runtime python probe', () => {
  const root = 'C:/Savant/home/hermes-agent'
  const windowsPython = runtimePythonPath(root, 'win32')

  test('missing interpreter fails with missing-python without spawning', () => {
    let spawned = false
    const result = probeRuntimePython(root, {
      platform: 'win32',
      exists: () => false,
      spawn: (() => {
        spawned = true
        return { status: 0 } as never
      }) as never
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('missing-python')
    expect(spawned).toBe(false)
  })

  test('runs the real contract command with cwd at the runtime root', () => {
    let called: { command: string; args: string[]; cwd: string } | null = null
    // Keep the fixture home free of unrelated PM facts so the in-tree venv wins.
    const isolatedRoot = path.join(os.tmpdir(), `probe-test-${process.pid}`, 'hermes-agent')
    const expectedPython = runtimePythonPath(isolatedRoot, 'win32')
    const result = probeRuntimePython(isolatedRoot, {
      platform: 'win32',
      exists: path => path === expectedPython,
      spawn: ((command: string, args: string[], options: { cwd: string }) => {
        called = { command, args, cwd: options.cwd }
        return { status: 0, stderr: '' } as never
      }) as never
    })
    expect(result).toMatchObject({ ok: true, reason: 'ok', code: 0 })
    expect(called).toEqual({
      command: expectedPython,
      args: ['-c', 'import hermes_bootstrap'],
      cwd: isolatedRoot
    })
  })

  test('a non-zero import failure reports the stderr and fails', () => {
    const result = probeRuntimePython(root, {
      platform: 'win32',
      exists: () => true,
      spawn: (() => ({
        status: 1,
        stderr: "ModuleNotFoundError: No module named 'hermes_bootstrap'"
      })) as never
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('import-failed')
    expect(result.stderr).toContain('ModuleNotFoundError')
  })
})
