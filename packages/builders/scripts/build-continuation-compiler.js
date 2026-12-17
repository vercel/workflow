/**
 * Build the Rust/Oxc Node continuation compiler for WASI and copy it to
 * dist/continuation-compiler.wasm. Builds with WORKFLOW_NODE_CONTINUATIONS=1
 * run it on each workflow file, so the build machine needs no Rust.
 *
 * The crate lives in packages/builders/continuation-compiler. Its
 * rust-toolchain.toml pins the toolchain and the target.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, '../continuation-compiler');
const output = resolve(here, '../dist/continuation-compiler.wasm');

execFileSync(
  'cargo',
  ['build', '--release', '--locked', '--lib', '--target', 'wasm32-wasip1'],
  { cwd: crate, stdio: 'inherit' }
);
mkdirSync(dirname(output), { recursive: true });
copyFileSync(
  resolve(
    crate,
    'target/wasm32-wasip1/release/workflow_continuation_compiler.wasm'
  ),
  output
);
