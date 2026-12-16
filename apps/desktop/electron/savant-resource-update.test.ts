import { expect, it, describe, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  APPLY_TASK_NAME,
  buildApplyScript,
  buildApplyTaskCommand,
  describeStagedProblem,
  readStagedResourceUpdate,
  resourcePackageUrl,
  waitForStagedResourceUpdate
} from './savant-resource-update'

describe('resourcePackageUrl', () => {
  it('points at the versioned zip next to the installer', () => {
    expect(resourcePackageUrl({ base: 'https://savant.subagent.bond/updates', version: '1.0.42' })).toBe(
      'https://savant.subagent.bond/updates/Savant-1.0.42-resources.zip'
    )
  })

  it('does not double the slash when the feed carries a trailing one', () => {
    expect(resourcePackageUrl({ base: 'https://savant.subagent.bond/updates/', version: '1.0.42' })).toBe(
      'https://savant.subagent.bond/updates/Savant-1.0.42-resources.zip'
    )
  })
})

describe('readStagedResourceUpdate', () => {
  const write = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-staged-'))
    for (const [name, body] of Object.entries(files)) {
      const target = path.join(dir, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, body)
    }
    return dir
  }

  it('accepts a package that carries a stamp and a real asar', () => {
    const dir = write({
      'app.asar': 'x'.repeat(4096),
      'install-stamp.json': JSON.stringify({ commit: 'abc1234', builtAt: '2026-12-09T00:00:00.000Z' })
    })

    expect(readStagedResourceUpdate(dir)).toEqual({ dir, commit: 'abc1234' })
  })

  it('refuses a download that never produced the asar', () => {
    const dir = write({ 'install-stamp.json': JSON.stringify({ commit: 'abc1234' }) })

    expect(readStagedResourceUpdate(dir)).toBeNull()
  })

  it('refuses a truncated asar — a few hundred bytes is a cut-off transfer', () => {
    const dir = write({
      'app.asar': 'x'.repeat(512),
      'install-stamp.json': JSON.stringify({ commit: 'abc1234' })
    })

    expect(readStagedResourceUpdate(dir)).toBeNull()
  })

  it('refuses a stamp with no commit, so a swap can never be blamed on a fallback build', () => {
    const dir = write({
      'app.asar': 'x'.repeat(4096),
      'install-stamp.json': JSON.stringify({ commit: '', source: 'fallback' })
    })

    expect(readStagedResourceUpdate(dir)).toBeNull()
  })

  it('refuses unreadable or non-JSON staging output instead of throwing', () => {
    const dir = write({
      'app.asar': 'x'.repeat(4096),
      'install-stamp.json': 'not json at all'
    })

    expect(readStagedResourceUpdate(dir)).toBeNull()
  })
})

describe('buildApplyTaskCommand', () => {
  it('runs the script through PowerShell with the bypass flag', () => {
    const command = buildApplyTaskCommand({
      powershellPath: 'powershell.exe',
      scriptPath: 'C:\\Temp\\savant-update\\apply-1.0.51.ps1'
    })

    // schtasks stores this verbatim; a quoted -File path would break parsing.
    expect(command).toBe(
      'powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\Temp\\savant-update\\apply-1.0.51.ps1'
    )
  })

  it('quotes a path that carries spaces, which schtasks would otherwise split', () => {
    const command = buildApplyTaskCommand({
      powershellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      scriptPath: 'C:\\Some Folder\\apply.ps1'
    })

    expect(command).toContain('"C:\\Program Files\\PowerShell\\7\\pwsh.exe"')
    expect(command).toContain('"C:\\Some Folder\\apply.ps1"')
  })
})

describe('describeStagedProblem', () => {
  it('names the failing part of an unreadable package', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-broken-'))

    const detail = describeStagedProblem(dir)

    expect(detail).toContain('asar=missing')
    // A stamp that is not there reports the read error, not a bare "missing" —
    // the error code is what distinguishes "never extracted" from "locked".
    expect(detail).toContain('stamp=read failed: ENOENT')
  })

  it('reports a clean package too, so a failure after this log is not the staging', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-ok-'))
    fs.writeFileSync(path.join(dir, 'app.asar'), 'x'.repeat(4096))
    fs.writeFileSync(path.join(dir, 'install-stamp.json'), JSON.stringify({ commit: 'abc1234' }))

    const detail = describeStagedProblem(dir)

    expect(detail).toContain('asar=size=4096')
    expect(detail).toContain('stamp=commit=string:abc1234')
  })
})

describe('readStagedResourceUpdate under Electron', () => {
  it('restores the asar flag even when the check throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-flag-'))
    const processLike = process as { noAsar?: boolean }
    const before = processLike.noAsar

    readStagedResourceUpdate(dir)

    // Leaving noAsar=true behind would make every later asar read in the app
    // bypass the container and break the running bundle's own file access.
    expect(processLike.noAsar).toBe(before)
  })

  it('reads a staged package with the flag set the way Electron sets it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-flag-on-'))
    fs.writeFileSync(path.join(dir, 'app.asar'), 'x'.repeat(4096))
    fs.writeFileSync(path.join(dir, 'install-stamp.json'), JSON.stringify({ commit: 'abc1234' }))
    const processLike = process as { noAsar?: boolean }
    processLike.noAsar = true

    const staged = readStagedResourceUpdate(dir)
    processLike.noAsar = undefined

    expect(staged).toEqual({ dir, commit: 'abc1234' })
  })
})

describe('waitForStagedResourceUpdate', () => {
  it('returns as soon as the package reads clean', async () => {
    const read = vi.fn().mockReturnValue({ dir: 'staged', commit: 'abc' })

    expect(await waitForStagedResourceUpdate('staged', 5, 1, read)).toEqual({ dir: 'staged', commit: 'abc' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('retries a package the OS still has locked instead of falling back', async () => {
    // A fresh extraction: the first reads throw on the locked files, the
    // third one succeeds — exactly the Defender/scan window in the field.
    const read = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(null)
      .mockReturnValue({ dir: 'staged', commit: 'abc123' })

    expect(await waitForStagedResourceUpdate('staged', 5, 1, read)).toEqual({ dir: 'staged', commit: 'abc123' })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('gives up after the attempt budget, so a real bad package still fails', async () => {
    const read = vi.fn().mockReturnValue(null)

    expect(await waitForStagedResourceUpdate('staged', 3, 1, read)).toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
  })
})

describe('buildApplyScript', () => {
  const script = buildApplyScript({
    processId: 4242,
    stagedDir: 'C:\\Temp\\staged',
    resourcesDir: 'C:\\Users\\home\\AppData\\Local\\Programs\\Savant\\resources',
    exePath: 'C:\\Users\\home\\AppData\\Local\\Programs\\Savant\\Savant.exe',
    logPath: 'C:\\Temp\\apply.log'
  })

  it('waits for the running app before touching installed files', () => {
    expect(script).toContain('Get-Process -Id 4242')
    // The copy helper is declared up front; the first call is what must land
    // after the wait.
    expect(script.indexOf('Get-Process -Id 4242')).toBeLessThan(script.indexOf('Copy-Checked -Src'))
  })

  it('copies the staged asar, the stamp, and the unpacked directory into resources', () => {
    expect(script).toContain("Copy-Checked -Src (Join-Path $staged 'app.asar') -Dst $target")
    expect(script).toContain("Copy-Checked -Src (Join-Path $staged 'install-stamp.json')")
    expect(script).toContain("'app.asar.unpacked'")
  })

  it('keeps the old unpacked tree until the new copy landed, then swaps asar and stamp', () => {
    // Old tree is renamed aside, not deleted: a copy that dies mid-way left an
    // asar with no chunks and the app would not start.
    expect(script).toContain('$retired = $oldUnpacked')
    expect(script).toContain('Move-Item -LiteralPath $oldUnpacked -Destination $retired -Force')
    expect(script).not.toMatch(/Remove-Item -LiteralPath \$oldUnpacked[^\n]*\n[^\n]*Copy-Checked/)

    // Order: unpacked first (asar names its chunks), asar next, stamp last.
    const unpackedCopy = script.indexOf('Copy-Checked -Src $newUnpacked')
    const asarCopy = script.indexOf("Copy-Checked -Src (Join-Path $staged 'app.asar')")
    const stampCopy = script.indexOf("Copy-Checked -Src (Join-Path $staged 'install-stamp.json')")

    expect(unpackedCopy).toBeGreaterThan(-1)
    expect(unpackedCopy).toBeLessThan(asarCopy)
    expect(asarCopy).toBeLessThan(stampCopy)
  })

  it('verifies the swap landed: stamp names the staged commit and asar size matches', () => {
    expect(script).toContain('stamp mismatch after swap')
    expect(script).toContain('asar size mismatch after swap')
    expect(script).toContain('files swapped; verified commit')
  })

  it('asks for elevation only when a copy is denied permission', () => {
    expect(script).toContain('-Verb RunAs')
    expect(script).toContain("Access is denied|UnauthorizedAccess")
  })

  it('relaunches and logs even when the swap fails', () => {
    expect(script).toContain('trap { Fail')
    expect(script).toContain('apply failed:')
  })

  it('starts the app again once the swap landed', () => {
    expect(script).toContain('Start-Process -FilePath')
    expect(script).toContain('Savant.exe')
  })

  it('quotes every path as a PowerShell literal', () => {
    expect(script).toContain("'C:\\Users\\home\\AppData\\Local\\Programs\\Savant\\resources'")
    expect(script).not.toContain('C:\\Users\\home\\AppData\\Local\\Programs\\Savant\\resources\r\n')
  })

  it('logs under a fixed file so a failed swap can be read afterwards', () => {
    expect(script).toContain('C:\\Temp\\apply.log')
    expect(script).toContain('Log "files swapped"')
  })
})
