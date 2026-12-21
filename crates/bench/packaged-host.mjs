import { readFileSync } from 'node:fs';
import { wasmPool } from './bridge.mjs';
import { createHost } from './workbench-host.mjs';

const bytes = readFileSync(new URL('./workflow.wasm.bin', import.meta.url));
const create = wasmPool(new WebAssembly.Module(bytes));
export default createHost('rust-wasm', create);

// Supply an application-specific guest while retaining the SDK's queue
// handler, World, step registry, and Rust replay and write planning.
export function withGuest(binding) {
  return createHost('rust-wasm', create, binding);
}
