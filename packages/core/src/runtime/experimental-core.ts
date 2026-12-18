import { WorkflowRuntimeError } from '@workflow/errors';
import {
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import type { Orchestrator } from './delivery.js';

// The experiment installs the host with a Node preload. Bundled copies of
// the SDK see the same host, without linking a native addon or Wasm into the
// default runtime. This is deliberately separate from the run's VM stamp.
const hostKey = Symbol.for('@workflow/core//experimentalCore/v1');
interface ExperimentalHost {
  name: 'rust-wasm' | 'rust-native';
  load(): Promise<Orchestrator>;
}

export function experimentalCore():
  | ((specVersion: number) => Promise<Orchestrator>)
  | undefined {
  const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
  if (!name || name === 'typescript') return;
  if (name !== 'rust-wasm' && name !== 'rust-native') {
    throw new WorkflowRuntimeError(
      `Invalid WORKFLOW_EXPERIMENTAL_CORE: ${name}`
    );
  }
  const host = (globalThis as { [hostKey]?: ExperimentalHost })[hostKey];
  if (host?.name !== name) {
    throw new WorkflowRuntimeError(`Missing experimental core host: ${name}`);
  }
  return async (specVersion) => {
    if (
      !Number.isInteger(specVersion) ||
      specVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR ||
      specVersion > SPEC_VERSION_LOCKS
    ) {
      throw new WorkflowRuntimeError(
        `${name} only supports spec 9–11 deliveries`
      );
    }
    return host.load();
  };
}
