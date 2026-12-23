import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, test } from 'vitest'

import {
  evaluateRuntimeReconcile,
  neutralizeStaleProviderOverride,
  readRuntimeStamp,
  runtimeResetMarkerPath,
  runtimeStampPath,
  writeRuntimeStamp
} from './runtime-sync'

const tempDirs: string[] = []
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-runtime-sync-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const target = { commit: '26be29840cd23b595de12b5336d8b1ecbbc9ce94', branch: 'savant-release', version: '1.0.62' }

const seedSavantProvider = (root: string) => {
  const dir = path.join(root, 'plugins', 'model-providers', 'savant')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'savant_core.py'), 'MAIN_ID = "quasar-v0.2"\n')
  fs.writeFileSync(path.join(dir, 'plugin.yaml'), 'name: savant\nversion: 0.2.0\n')
}

test('matching runtime stamp and real git HEAD need no reset', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  seedSavantProvider(root)
  writeRuntimeStamp(root, target)
  const decision = evaluateRuntimeReconcile({
    root,
    hermesHome: home,
    target,
    readHead: () => target.commit
  })
  assert.equal(decision.action, 'none')
  assert.equal(readRuntimeStamp(root)?.commit, target.commit)
})

test('runtime that matches commit but lacks the Quasar provider plugin resets', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  writeRuntimeStamp(root, target)
  const decision = evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => target.commit })
  assert.equal(decision.action, 'reset')
  assert.equal(decision.reason, 'runtime-provider-missing')
})

test('missing runtime stamp, head mismatch, branch/version mismatch and reset marker trigger reset', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  const oldHead = '5bf0b218033190b16b1969824531cd709e07a631'
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => oldHead }).reason,
    'runtime-stamp-missing'
  )
  // An interrupted bootstrap whose checkout already reached the target must resume.
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => target.commit }).action,
    'bootstrap'
  )
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => target.commit }).reason,
    'runtime-incomplete-target'
  )

  writeRuntimeStamp(root, target)
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => '5bf0b218033190b16b1969824531cd709e07a631' }).reason,
    'runtime-head-mismatch'
  )
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target: { ...target, branch: 'main' }, readHead: () => target.commit }).reason,
    'runtime-stamp-branch-mismatch'
  )
  assert.equal(
    evaluateRuntimeReconcile({ root, hermesHome: home, target: { ...target, version: '1.0.63' }, readHead: () => target.commit }).reason,
    'runtime-stamp-version-mismatch'
  )

  fs.writeFileSync(runtimeResetMarkerPath(home), '1')
  assert.equal(evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => target.commit }).reason, 'reset-marker')
})

test('missing runtime bootstraps directly; unreadable stamp is reset', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  assert.equal(evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => null }).action, 'bootstrap')
  fs.mkdirSync(root)
  fs.writeFileSync(runtimeStampPath(root), '{broken')
  assert.equal(
    evaluateRuntimeReconcile({
      root,
      hermesHome: home,
      target,
      readHead: () => '5bf0b218033190b16b1969824531cd709e07a631'
    }).reason,
    'runtime-stamp-missing'
  )
})

test('a stale per-user Savant provider copy is moved aside instead of overriding the bundled v0.2 plugin', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  const userPlugins = path.join(home, '.hermes', 'plugins')
  const source = path.join(root, 'plugins', 'model-providers', 'savant')
  const targetDir = path.join(userPlugins, 'model-providers', 'savant')
  fs.mkdirSync(source, { recursive: true })
  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(path.join(source, 'savant_core.py'), 'MAIN_ID = "quasar-v0.2"\n')
  fs.writeFileSync(path.join(targetDir, 'savant_core.py'), 'MAIN_ID = "pulsar-v0.2"\n')
  fs.writeFileSync(path.join(targetDir, 'plugin.yaml'), 'version: 0.1.0\n')

  assert.equal(neutralizeStaleProviderOverride(root, { userPluginsDir: userPlugins }), true)
  assert.equal(fs.existsSync(targetDir), false)
  const stale = fs.readdirSync(path.dirname(targetDir)).find(name => name.startsWith('savant.stale-'))
  assert.ok(stale)
  assert.match(fs.readFileSync(path.join(path.dirname(targetDir), stale!, 'savant_core.py'), 'utf8'), /pulsar-v0\.2/)
})

test('an identical per-user provider copy is left alone', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  const userPlugins = path.join(home, '.hermes', 'plugins')
  const source = path.join(root, 'plugins', 'model-providers', 'savant')
  const targetDir = path.join(userPlugins, 'model-providers', 'savant')
  fs.mkdirSync(source, { recursive: true })
  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(path.join(source, 'savant_core.py'), 'same\n')
  fs.writeFileSync(path.join(targetDir, 'savant_core.py'), 'same\n')
  assert.equal(neutralizeStaleProviderOverride(root, { userPluginsDir: userPlugins }), false)
  assert.equal(fs.existsSync(targetDir), true)
})

test('a stamp-matched checkout without .git is trusted instead of wiped', () => {
  // The 1.0.65 client loop: `reset: runtime-head-missing` deleted a runtime whose stamp
  // matched every version check, bootstrap re-cloned it, HEAD stayed unreadable — forever.
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(root, { recursive: true })
  seedSavantProvider(root)
  writeRuntimeStamp(root, target)
  const decision = evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => null })
  assert.equal(decision.action, 'none')
  assert.equal(decision.reason, 'runtime-head-unreadable')
})

test('an unreadable HEAD with a matching stamp does not reset, whether or not .git is there', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  seedSavantProvider(root)
  writeRuntimeStamp(root, target)
  const decision = evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => null })
  assert.equal(decision.action, 'none')
  assert.equal(decision.reason, 'runtime-head-unreadable')
})

test('a checkout without .git and without the provider plugin still resets', () => {
  const home = tempDir()
  const root = path.join(home, 'hermes-agent')
  fs.mkdirSync(root, { recursive: true })
  writeRuntimeStamp(root, target)
  const decision = evaluateRuntimeReconcile({ root, hermesHome: home, target, readHead: () => null })
  assert.equal(decision.action, 'reset')
  assert.equal(decision.reason, 'runtime-head-missing')
})
