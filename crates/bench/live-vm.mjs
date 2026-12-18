// Only imported by the isolated spec 9 delivery module. Rust uses the Node
// delivery loop for both guest engines; live-workflow selects the actual VM.
import { useQuickJSVm as reference } from '../../packages/core/dist/runtime/vm-mode.js';
import { currentDriver } from './live-workflow.mjs';

export * from '../../packages/core/dist/runtime/vm-mode.js';

export function useQuickJSVm(run) {
  if (currentDriver()?.localWorld) return false;
  return reference(run);
}
