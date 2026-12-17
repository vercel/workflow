import { readFile } from 'node:fs/promises';
import { WorkflowBuildError } from '@workflow/errors';

/**
 * Runs the Rust/Oxc Node continuation compiler, built for WASI by
 * `scripts/build-continuation-compiler.js`, for builds with
 * `WORKFLOW_NODE_CONTINUATIONS=1`.
 *
 * The compiler takes a workflow file's source and the SWC step IDs of its
 * steps, and returns the same source with a continuation companion attached to
 * one workflow function at `Symbol.for('workflow.experimental.nodeContinuation')`.
 * The Node runtime uses the companion to restore a run from a checkpoint
 * instead of replaying it. A workflow outside what the compiler supports gets
 * no companion and replays as before.
 */

export interface NodeContinuationModuleRequest {
  /** Source of the library/helper module, as given to SWC. */
  source: string;
  /** Path relative to the project, as given to SWC. */
  filename: string;
  /** SWC step ID of each step function in the file, by function name. */
  stepIds: Record<string, string>;
}

export interface NodeContinuationRequest {
  /** Source of the workflow file, as given to SWC. */
  source: string;
  /** Path relative to the project, as given to SWC. Its extension selects TypeScript. */
  filename: string;
  /** Name of the workflow function. */
  workflow: string;
  /** SWC step ID of each step function in the file, by function name. */
  stepIds: Record<string, string>;
}

export type NodeContinuationResult =
  | { ok: true; code: string }
  | { ok: false; reason: string };

export interface SkippedLibraryProgram {
  name: string;
  reason: string;
}

export type NodeContinuationModuleResult =
  | {
      ok: true;
      code: string;
      compiled: string[];
      skipped: SkippedLibraryProgram[];
    }
  | { ok: false; reason: string };

/** Which workflows of a build got a companion, and why the others did not. */
export type NodeContinuationReport = Map<
  string,
  { filename: string; workflow: string; reason?: string }
>;

/** A compiled WebAssembly module. */
export type CompilerModule = object;

/**
 * The `WebAssembly` global. The package's `lib: ["es2022"]` leaves out the DOM
 * lib that declares it, as in `@workflow/core`'s QuickJS runtime.
 */
const WebAssemblyGlobal = (globalThis as any).WebAssembly as {
  compile(bytes: Uint8Array): Promise<CompilerModule>;
  instantiate(
    module: CompilerModule,
    imports: Record<string, Record<string, unknown>>
  ): Promise<{ exports: unknown }>;
};

interface CompilerExports {
  memory: { buffer: ArrayBuffer };
  _initialize(): void;
  continuation_alloc(len: number): number;
  continuation_compile(ptr: number, len: number): number;
  continuation_compile_module(ptr: number, len: number): number;
  continuation_result_ptr(): number;
  continuation_result_len(): number;
}

const wasmUrl = new URL('./continuation-compiler.wasm', import.meta.url);
let compiled: Promise<CompilerModule> | undefined;

/** Compile the compiler, as the tests do with a module built elsewhere. */
export function loadModule(url: URL): Promise<CompilerModule> {
  return readFile(url).then(
    (bytes) => WebAssemblyGlobal.compile(bytes),
    (error) => {
      throw new WorkflowBuildError(
        `The Node continuation compiler is missing at ${url.pathname}.`,
        {
          hint: 'Build @workflow/builders with Rust installed, or unset WORKFLOW_NODE_CONTINUATIONS.',
          cause: error,
        }
      );
    }
  );
}

async function invokeCompiler(
  exportName: 'continuation_compile' | 'continuation_compile_module',
  request: object,
  module?: CompilerModule
): Promise<{ status: number; output: string; stderr: string }> {
  if (!module) {
    compiled ??= loadModule(wasmUrl);
    module = await compiled;
  }
  let exports: CompilerExports | undefined;
  let stderr = '';
  const memory = () => {
    if (!exports) throw new Error('WASI call before instantiation');
    return exports.memory.buffer;
  };
  const ok = 0;
  const wasi = {
    random_get(ptr: number, len: number) {
      const bytes = new Uint8Array(memory(), ptr >>> 0, len >>> 0);
      for (let at = 0; at < bytes.length; at += 65536) {
        crypto.getRandomValues(bytes.subarray(at, at + 65536));
      }
      return ok;
    },
    environ_sizes_get(countPtr: number, sizePtr: number) {
      const view = new DataView(memory());
      view.setUint32(countPtr >>> 0, 0, true);
      view.setUint32(sizePtr >>> 0, 0, true);
      return ok;
    },
    environ_get() {
      return ok;
    },
    clock_time_get(_id: number, _precision: bigint, timePtr: number) {
      new DataView(memory()).setBigUint64(
        timePtr >>> 0,
        BigInt(Date.now()) * 1_000_000n,
        true
      );
      return ok;
    },
    fd_write(_fd: number, iovs: number, count: number, writtenPtr: number) {
      const view = new DataView(memory());
      let written = 0;
      for (let index = 0; index < count; index++) {
        const base = (iovs >>> 0) + index * 8;
        const ptr = view.getUint32(base, true);
        const len = view.getUint32(base + 4, true);
        stderr += new TextDecoder().decode(new Uint8Array(memory(), ptr, len));
        written += len;
      }
      view.setUint32(writtenPtr >>> 0, written, true);
      return ok;
    },
    proc_exit(code: number) {
      throw new Error(`exited with code ${code}`);
    },
  };
  const instance = await WebAssemblyGlobal.instantiate(module, {
    wasi_snapshot_preview1: wasi,
  });
  exports = instance.exports as unknown as CompilerExports;
  exports._initialize();

  const input = new TextEncoder().encode(JSON.stringify(request));
  const ptr = exports.continuation_alloc(input.length) >>> 0;
  new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
  const status = exports[exportName](ptr, input.length);
  const output = new TextDecoder().decode(
    new Uint8Array(
      exports.memory.buffer,
      exports.continuation_result_ptr() >>> 0,
      exports.continuation_result_len() >>> 0
    )
  );
  return { status, output, stderr };
}

/**
 * Compile one workflow. A fresh instance runs each call, so a crash in one
 * cannot leave state behind for the next.
 */
export async function compileNodeContinuation(
  request: NodeContinuationRequest,
  module?: CompilerModule
): Promise<NodeContinuationResult> {
  try {
    const { status, output } = await invokeCompiler(
      'continuation_compile',
      request,
      module
    );
    return status === 0
      ? { ok: true, code: output }
      : { ok: false, reason: output };
  } catch (error) {
    throw new WorkflowBuildError(
      `The Node continuation compiler crashed on workflow "${request.workflow}" in ${request.filename}: ${String(error)}`,
      {
        hint: 'This is a bug in the compiler. Unset WORKFLOW_NODE_CONTINUATIONS to build without it.',
        cause: error,
      }
    );
  }
}

/**
 * Compile a library/helper module (including `node_modules` packages such as
 * `@ai-sdk/workflow`) so its top-level classes, async functions, async class
 * methods, and `async function*` generators participate in cross-module
 * continuations. Returns the compiled source along with which programs were
 * compiled and why any individual functions were skipped.
 */
export async function compileNodeContinuationModule(
  request: NodeContinuationModuleRequest,
  module?: CompilerModule
): Promise<NodeContinuationModuleResult> {
  try {
    const { status, output } = await invokeCompiler(
      'continuation_compile_module',
      request,
      module
    );
    if (status !== 0) {
      return { ok: false, reason: output };
    }
    const parsed = JSON.parse(output) as {
      code: string;
      compiled: string[];
      skipped: SkippedLibraryProgram[];
    };
    return {
      ok: true,
      code: parsed.code,
      compiled: parsed.compiled,
      skipped: parsed.skipped,
    };
  } catch (error) {
    return { ok: false, reason: String(error) };
  }
}
