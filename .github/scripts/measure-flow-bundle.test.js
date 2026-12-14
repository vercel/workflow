const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// The script is ESM; load it lazily from the CJS test file.
const loadModule = () => import('./measure-flow-bundle.mjs');

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return Buffer.byteLength(content);
}

/**
 * Lays out a nitro server output the way nitro 3 writes one on a Linux runner
 * whose Node.js is pnpm-managed: bundled chunks, traced native dependencies,
 * and the build host's own Node.js executable traced in as a `node` package.
 */
function nitroOutput({ withNodeRuntime, nodeRuntimeDir = 'node' }) {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-flow-'));
  const server = path.join(appDir, '.output/server');
  const keptFiles = {
    'index.mjs': 'export default {};\n'.repeat(50),
    '_libs/cbor-x.mjs': 'export const x = 1;\n',
    'node_modules/cbor-extract/index.js':
      "module.exports = require('node-gyp-build-optional-packages')(__dirname);\n",
    'node_modules/@cbor-extract/cbor-extract-linux-x64/node.napi.glibc.node':
      'native',
  };
  let kept = 0;
  for (const [rel, content] of Object.entries(keptFiles)) {
    kept += writeFile(server, rel, content);
  }
  let runtime = 0;
  if (withNodeRuntime) {
    const dir = `node_modules/${nodeRuntimeDir}`;
    runtime += writeFile(server, `${dir}/bin/node`, 'ELF'.repeat(4096));
    runtime += writeFile(
      server,
      `${dir}/package.json`,
      JSON.stringify({ name: 'node', bin: { node: 'bin/node' } })
    );
  }
  return { appDir, kept, keptCount: Object.keys(keptFiles).length, runtime };
}

test('nitro framework output counts traced dependencies', async () => {
  const { nitroOutputTier2 } = await loadModule();
  const { appDir, kept, keptCount } = nitroOutput({ withNodeRuntime: false });

  const metric = nitroOutputTier2(appDir);

  assert.strictEqual(metric.raw, kept);
  assert.strictEqual(metric.fileCount, keptCount);
  assert.doesNotMatch(metric.note, /Node\.js runtime/);
});

test('nitro framework output excludes the traced build-host Node.js runtime', async () => {
  const { nitroOutputTier2 } = await loadModule();
  const { appDir, kept, keptCount, runtime } = nitroOutput({
    withNodeRuntime: true,
  });
  assert.ok(runtime > kept, 'fixture runtime should dominate the output');

  const metric = nitroOutputTier2(appDir);

  assert.strictEqual(metric.raw, kept);
  assert.strictEqual(metric.fileCount, keptCount);
  assert.match(metric.note, /excludes the traced Node\.js runtime \(2 files/);
});

test('nitro framework output excludes a non-hoisted Node.js runtime version', async () => {
  const { nitroOutputTier2 } = await loadModule();
  const { appDir, kept } = nitroOutput({
    withNodeRuntime: true,
    nodeRuntimeDir: '.nf3/node@24.24.0',
  });

  assert.strictEqual(nitroOutputTier2(appDir).raw, kept);
});

test('nitro framework output keeps packages whose names only start with "node"', async () => {
  const { nitroOutputTier2 } = await loadModule();
  const { appDir, kept } = nitroOutput({ withNodeRuntime: false });
  const extra = writeFile(
    path.join(appDir, '.output/server'),
    'node_modules/node-gyp-build-optional-packages/index.js',
    'module.exports = () => {};\n'
  );

  assert.strictEqual(nitroOutputTier2(appDir).raw, kept + extra);
});
