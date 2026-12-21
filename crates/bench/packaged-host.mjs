import { fileURLToPath } from 'node:url';
import { binding, createHost } from './workbench-host.mjs';

// The archive pins the binding. A missing binary is never a reason to
// silently run the other implementation.
export const engine = import.meta.workflowCore;
const binary = engine === 'rust-native' ? 'workflow.node' : 'workflow.wasm.bin';
const create = binding(engine, fileURLToPath(new URL(binary, import.meta.url)));
export default createHost(engine, create);

// Supply an application-specific guest while retaining the SDK's queue
// handler, World, step registry, and Rust replay and write planning.
export function withGuest(binding) {
  return createHost(engine, create, binding);
}
