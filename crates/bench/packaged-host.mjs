import { readFileSync } from 'node:fs';
import { wasmPool } from './bridge.mjs';
import { createHost } from './workbench-host.mjs';

const bytes = readFileSync(new URL('./workflow.wasm.bin', import.meta.url));
export default createHost('rust-wasm', wasmPool(new WebAssembly.Module(bytes)));
