/**
 * Vitest config for the updater E2E helpers that live under `tests/e2e/`.
 *
 * These files are TypeScript but not part of `apps/desktop`'s tsconfig or its
 * vitest projects (`electron/**`, `src/**`, `e2e/**`), so they get their own
 * minimal project here and are run explicitly:
 *
 *   cd apps/desktop
 *   ./node_modules/.bin/vitest run --config ../../tests/e2e/vitest.config.mts
 *   # or one file:
 *   ./node_modules/.bin/vitest run --config ../../tests/e2e/vitest.config.mts update-server.test.ts
 *
 * `root` is this directory, so the default include pattern cannot reach into
 * the desktop suite and the JS-only PR lane stays green.
 *
 * The object is plain (no `defineConfig` import) on purpose: this directory has
 * no `node_modules`, so a bare `vitest/config` specifier would not resolve from
 * here. `globals: true` likewise keeps the test files free of a `vitest` import.
 * The `.mts` extension is required — there is no `"type": "module"` package.json
 * above this directory, and Vite warns about ESM syntax in a CJS-loaded config.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url))

export default {
  root: here,
  test: {
    name: 'updater-e2e-helpers',
    environment: 'node',
    include: ['**/*.test.ts'],
    globals: true,
    isolate: true,
    // Throttled transfers are measured in seconds by design; the 5 s default
    // would turn a correct slow-link assertion into a timeout.
    testTimeout: 30_000,
    hookTimeout: 30_000
  }
}
