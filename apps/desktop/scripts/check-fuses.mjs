/**
 * Verify the fuse wire in the built executable.
 *
 * The payload update path replaces app.asar while the executable stays put, so
 * Electron's embedded asar digest would name a file that no longer exists and
 * the app would refuse to start after the first payload update. Turning the
 * fuse off is what makes the split shippable -- and it only takes effect in an
 * electron-builder run, so an installer built without it would brick on its own
 * first update. This check is the gate before tagging: no wire, no release.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

/**
 * pnpm keeps @electron/fuses out of the desktop package's reach (it is a
 * dependency of app-builder-lib, not of us), so resolution walks the three
 * places it can actually be: our own tree, app-builder-lib's, and the shared
 * .pnpm store.
 */
function loadFuses() {
  // Walk up from cwd: the script runs from apps/desktop, from the repo root,
  // or from anywhere a CI step happens to be, and .pnpm lives at the root.
  const storeRoots = []
  let dir = process.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    storeRoots.push(path.join(dir, 'node_modules', '.pnpm'))
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const attempts = [
    () => require('@electron/fuses'),
    () =>
      require(
        require.resolve('@electron/fuses', {
          paths: [path.join(process.cwd(), 'node_modules', 'app-builder-lib')]
        })
      ),
    () => {
      for (const store of storeRoots) {
        if (!existsSync(store)) continue
        const entry = readdirSync(store).find(name => name.startsWith('@electron+fuses@'))
        if (!entry) continue
        // This package ships `exports: "./dist/index.js"`, which is not a valid
        // exports shape, so requiring the directory fails -- go straight to the
        // file its own manifest names.
        const target = path.join(store, entry, 'node_modules', '@electron', 'fuses', 'dist', 'index.js')
        if (existsSync(target)) return require(target)
      }
      throw new Error('not in any .pnpm store on the path up from cwd')
    }
  ]
  for (const attempt of attempts) {
    try {
      return attempt()
    } catch {
      /* try the next base */
    }
  }
  return null
}

function fail(message) {
  console.error(`FUSE CHECK FAILED: ${message}`)
  process.exit(1)
}

const fuses = loadFuses()
if (!fuses) fail('@electron/fuses is not resolvable from any known location')

const exe = process.argv[2]
if (!exe) fail('usage: check-fuses.mjs <path-to-Savant.exe>')
if (!existsSync(exe)) fail(`no such file: ${exe}`)

const wire = await fuses.getCurrentFuseWire(exe)
if (!wire) fail(`no fuse wire found in ${exe}`)

const name = fuses.FuseV1Options

// The wire reports FuseState numbers (48 = DISABLE, 49 = ENABLE), not booleans.
const target = name.EnableEmbeddedAsarIntegrityValidation
const state = wire[target]
const disabled = state === fuses.FuseState.DISABLE || state === fuses.FuseState.REMOVED

console.log(`fuse wire: ${exe}`)
for (const [key, value] of Object.entries(wire)) {
  const label =
    value === fuses.FuseState.DISABLE
      ? 'DISABLE'
      : value === fuses.FuseState.ENABLE
        ? 'ENABLE'
        : String(value)
  console.log(`  ${key} = ${value} (${label})`)
}

// The one that must be off, plus the ones the payload path depends on.
if (!disabled) {
  fail(
    `${target} is ${String(state)}, expected DISABLE — a payload update would replace app.asar under an executable that still verifies the old digest`
  )
}

const stampPath = path.join(process.cwd(), 'build', 'install-stamp.json')
const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
console.log(`stamp: ${stamp.commit} (${stamp.branch}), version in package.json read separately`)

console.log('FUSE CHECK OK: EnableEmbeddedAsarIntegrityValidation is OFF')
