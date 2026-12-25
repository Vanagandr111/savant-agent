// The helper tests run with `globals: true` (see vitest.config.ts) so they need
// no bare `vitest` import — this directory has no node_modules, and a bare
// specifier would not resolve from here. Path reference, not a module
// specifier, for the same reason.

/// <reference path="../../apps/desktop/node_modules/vitest/globals.d.ts" />
