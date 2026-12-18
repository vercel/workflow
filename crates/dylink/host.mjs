// Experimental loader using the stock quickjs-wasi extension API. Only the
// bootstrap crosses JS. The adapter calls the provider via call_indirect.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { deserialize, serialize } from 'node:v8';
import { encodeDelivery } from '../bench/bridge.mjs';
import { getQuickModule, installQuickGuest, QuickJS } from '../bench/guest.mjs';
import { portableValue, transfer } from '../bench/handles.mjs';
import { provider, providerBytes, read, verifyImports } from './provider.mjs';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const version = require('quickjs-wasi/package.json').version;
const quickModule = getQuickModule();
if (version !== '3.10.0')
  throw new Error(`Unsupported QuickJS-WASI ABI: ${version}`);

const adapterBytes = read('quickjs.so');
const adapter = new WebAssembly.Module(adapterBytes);

// A snapshot includes pointers and function indices, not the binaries.
// The names in the stock snapshot alone cannot detect a recompiled DLL.
const fingerprint = [
  version,
  readFileSync(require.resolve('quickjs-wasi/quickjs.wasm')),
  providerBytes,
  adapterBytes,
]
  .map((value) => createHash('sha256').update(value).digest('hex'))
  .join(':');

verifyImports(provider, quickModule, 'workflow_publish_v1');
verifyImports(adapter, quickModule, 'workflow_resolve_v1');

function options(restoring) {
  // Never share table indices or addresses across VMs. On restore the
  // binding is already in the captured linear memory; neither init runs.
  let address;
  return {
    wasm: quickModule,
    extensions: [
      {
        name: 'workflow-provider',
        wasm: provider,
        initFn: 'workflow_provider_init',
        wasi: () => ({
          workflow_publish_v1(ptr) {
            if (restoring || address || !ptr)
              throw new Error('Invalid provider registration');
            address = ptr;
            return 0;
          },
        }),
      },
      {
        name: 'workflow',
        wasm: adapter,
        wasi: () => ({
          workflow_resolve_v1() {
            if (restoring || !address) throw new Error('Missing provider');
            const ptr = address;
            address = undefined;
            return ptr;
          },
        }),
      },
    ],
  };
}

export async function createVm() {
  return QuickJS.create(options(false));
}

// The same optional recovery contract as a split guest/scheduler frame. In
// this provider the image already includes the Rust engine and heap.
export function imageAdapter(input, program) {
  async function open(bytes) {
    const vm = await linkedGuest(input, program, bytes && deserialize(bytes));
    return {
      deliver: (history, turn, after) =>
        vm.deliver(history, turn, undefined, after),
      capture: () => serialize(vm.snapshot()),
      dispose: () => vm.dispose(),
    };
  }
  return {
    open,
    checkpoint: {
      format: 'quickjs-image-v1',
      build: createHash('sha256')
        .update(fingerprint)
        .update(program.source)
        .digest('hex'),
      open,
    },
  };
}

// Runs inside the VM. The adapter maps reduced guest values to handles;
// only the signed-word comparison restricts application values to i32.
function installTyped(emit, handles) {
  const activate = globalThis.activate;
  const reply = globalThis.reply;
  function payload(value) {
    if (handles) return value?.$workflow === 'null' ? null : value;
    if ((value | 0) !== value) throw new TypeError('Expected a signed word');
    return value;
  }
  globalThis.activate = (first_id, now_ms, pairs) => {
    const jobs = [];
    for (let i = 0; i < pairs.length; i += 2)
      jobs.push({ id: pairs[i], value: pairs[i + 1] });
    activate({ Activate: { first_id, turn: { now_ms, jobs } } });
  };
  function send({ Step, Sleep, Hook, RetryingStep }) {
    if (Step) emit(1, Step.name, payload(Step.input), 0, 0);
    else if (Sleep) emit(2, '', 0, 0, Sleep.delay_ms);
    else if (Hook) emit(3, Hook.token, 0, 0, 0);
    else if (RetryingStep) {
      const { name, input, max_retries, delay_ms } = RetryingStep;
      if (max_retries >>> 0 !== max_retries)
        throw new TypeError('Expected unsigned retry count');
      emit(4, name, payload(input), max_retries, delay_ms);
    } else throw new Error('Unknown call');
  }
  globalThis.reply = () => {
    const { calls, result } = reply().Reply;
    for (const call of calls) send(call);
    if (result !== null) emit(0, '', payload(result), 0, 0);
  };
}

// Capture trusted entry points before evaluating any workflow code. Guest
// code must not drive the engine or dispose a session mid-activation.
function capture(vm, input, program) {
  if (program.handles && input !== undefined) {
    const bytes = transfer.encode(portableValue(input));
    vm.withScope(() => {
      const arg = vm.callFunction(
        vm.global.getProp('workflowArgument'),
        vm.undefined,
        vm.newUint8Array(bytes)
      );
      vm.global.setProp('input', arg);
    });
  }
  const drive = vm.global.getProp(
    program.handles
      ? 'workflowDriveHandles'
      : program.direct
        ? 'workflowDriveWords'
        : 'workflowDrive'
  );
  const emit = vm.global.getProp('workflowEmit');
  const close = vm.global.getProp('workflowClose');
  vm.evalCode(`delete globalThis.workflowDrive; delete globalThis.workflowClose;
    delete globalThis.workflowBytes; delete globalThis.workflowAdvance;
    delete globalThis.workflowDriveWords; delete globalThis.workflowDriveHandles; delete globalThis.workflowArgument;
    delete globalThis.workflowEmit;`).dispose();
  installQuickGuest(vm, program.handles ? undefined : input, program);
  if (program.direct)
    vm.evalCode(`(${installTyped.toString()})`).consume((fn) =>
      vm
        .callFunction(
          fn,
          vm.undefined,
          emit,
          program.handles ? vm.true : vm.false
        )
        .dispose()
    );
  emit.dispose();
  const activate = vm.global.getProp('activate');
  const reply = vm.global.getProp('reply');
  vm.evalCode('delete globalThis.activate; delete globalThis.reply;').dispose();
  return [drive, close, activate, reply];
}

export async function linkedGuest(input, program, saved) {
  if (!program.binary && !program.direct)
    throw new Error('Expected binary or typed DLL adapter');
  if (
    program.direct &&
    !program.handles &&
    input !== undefined &&
    (input | 0) !== input
  )
    throw new TypeError('Expected signed word input');
  if (
    saved &&
    (saved.fingerprint !== fingerprint ||
      saved.source !== program.source ||
      saved.handles !== program.handles)
  )
    throw new Error('Snapshot build mismatch');
  const vm = saved
    ? await QuickJS.restore(
        QuickJS.deserializeSnapshot(saved.bytes),
        options(true)
      )
    : await createVm();
  try {
    const handles = saved
      ? saved.tokens.map((token) => vm.importHandle(token))
      : capture(vm, input, program);
    const [drive, close, activate, reply] = handles;
    return {
      deliver(history, turn, measure, after) {
        const bytes = encodeDelivery(history, turn, after);
        const frame = vm
          .newUint8Array(bytes)
          .consume((arg) =>
            vm
              .callFunction(drive, vm.undefined, arg, activate, reply)
              .consume((res) => res.toUint8Array())
          );
        measure?.(bytes.byteLength + frame.byteLength);
        if (frame[0] === 69)
          throw new Error(new TextDecoder().decode(frame.subarray(1)));
        if (frame[0] !== 72) throw new Error('Expected commit');
        return transfer.decode(
          Buffer.from(frame.buffer, frame.byteOffset + 1, frame.byteLength - 1)
        );
      },
      snapshot() {
        const tokens = handles.map((h) => vm.exportHandle(h));
        return {
          fingerprint,
          source: program.source,
          handles: program.handles,
          tokens,
          bytes: vm.snapshotBytes(),
        };
      },
      dispose() {
        try {
          vm.callFunction(close, vm.undefined).dispose();
        } finally {
          for (const h of handles) h.dispose();
          vm.dispose();
        }
      },
    };
  } catch (error) {
    vm.dispose();
    throw error;
  }
}
