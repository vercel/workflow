// Install only a lazy binding in each worker; no SDK imports, compilation
// or database access at preload time. Production servers load the standalone
// package instead of installing the development import hooks.
import assert from 'node:assert/strict';

const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
assert.ok(
  name === 'rust-wasm' || name === 'rust-native',
  'expected a Rust core'
);
assert.ok(
  ['local', '@workflow/world-postgres'].includes(
    process.env.WORKFLOW_TARGET_WORLD
  )
);
assert.ok(['node', 'quickjs'].includes(process.env.WORKFLOW_VM));
assert.ok(
  [undefined, '9', '10', '11'].includes(process.env.WORKFLOW_SPEC_VERSION)
);

const packaged = process.env.WORKFLOW_CORE_HOST_URL;
let host;
Object.defineProperty(
  globalThis,
  Symbol.for('@workflow/core//experimentalCore/v1'),
  {
    value: {
      name,
      load() {
        if (packaged) {
          host ??= import(packaged).then((mod) => {
            assert.equal(mod.engine, name);
            return mod.default;
          });
          return host;
        }
        host ??= import('./live-host.mjs')
          .then(() => import('./workbench-host.mjs'))
          .then(({ createHost }) => createHost(name));
        return host;
      },
    },
  }
);
