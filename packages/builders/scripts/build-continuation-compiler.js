/**
 * Build the Rust/Oxc Node continuation compiler for WASI and copy it to
 * dist/continuation-compiler.wasm. Builds with WORKFLOW_NODE_CONTINUATIONS=1
 * run it on each workflow file, so the build machine needs no Rust.
 *
 * The crate lives in packages/builders/continuation-compiler. When cargo or
 * the wasm32-wasip1 target is unavailable (e.g. Vercel preview containers),
 * fall back to the checked-in prebuilt workflow_continuation_compiler.wasm.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, '../continuation-compiler');
const prebuilt = resolve(crate, 'workflow_continuation_compiler.wasm');
const built = resolve(
  crate,
  'target/wasm32-wasip1/release/workflow_continuation_compiler.wasm'
);
const output = resolve(here, '../dist/continuation-compiler.wasm');

mkdirSync(dirname(output), { recursive: true });

let hasCargo = false;
try {
  execFileSync('cargo', ['--version'], { stdio: 'ignore' });
  hasCargo = true;
} catch {
  hasCargo = false;
}

if (
  hasCargo &&
  (!existsSync(prebuilt) ||
    process.env.WORKFLOW_REBUILD_CONTINUATION_COMPILER === '1')
) {
  execFileSync(
    'cargo',
    ['build', '--release', '--locked', '--lib', '--target', 'wasm32-wasip1'],
    { cwd: crate, stdio: 'inherit' }
  );
  copyFileSync(built, output);
} else if (existsSync(prebuilt)) {
  copyFileSync(prebuilt, output);
} else {
  throw new Error(
    `Missing ${prebuilt} and cargo is not available to build the continuation compiler.`
  );
}
