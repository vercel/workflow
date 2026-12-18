import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createContext, Script } from 'node:vm';
import { portableValue, registry, transfer } from './handles.mjs';
import { installResources } from './resource-guest.mjs';
import { sdkValues } from './sdk-values.mjs';
import { installShadow } from './shadow-guest.mjs';

function portable(value, binary) {
  if (value === undefined) return undefined;
  const reduced = portableValue(value);
  return binary ? transfer.encode(reduced) : JSON.stringify(reduced);
}

// Use the exact QuickJS build installed for the production TypeScript SDK.
const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const { QuickJS } = require('quickjs-wasi');
const wasm = new WebAssembly.Module(
  readFileSync(require.resolve('quickjs-wasi/quickjs.wasm'))
);
export { QuickJS, wasm as quickModule };

// The matched delivery benchmark also registers this exact function with the
// TypeScript SDK. Keep it self-contained: the source runs inside the guest.
export async function workflow(count) {
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  const sleep = globalThis[Symbol.for('WORKFLOW_SLEEP')];
  const next = step('next');
  const save = step('save');
  let value = 0;
  for (let i = 0; i < count; i++) value = await next(value);
  await sleep(1000);
  return save(value);
}

// QuickJS-WASI already copies values into a separate Wasm heap. A flat
// array avoids creating and walking control objects property by property
// for a single resolution or step. Other turns use the complete message.
function quickWire() {
  return {
    input: (value) => value,
    activation(message) {
      if (!Array.isArray(message)) return message.Activate;
      const [first_id, now_ms, id, value] = message;
      return { first_id, turn: { now_ms, jobs: [{ id, value }] } };
    },
    reply(message) {
      const { calls, result } = message.Reply;
      const step = calls.length === 1 && calls[0].Step;
      if (
        step &&
        result === null &&
        Object.values(message.Hooks).every((v) => v.length === 0)
      )
        return [step.name, step.input];
      return [2, message];
    },
  };
}

// Copy the already projected wire tree using the receiving realm's
// constructors. Only the Node host and its VM share an isolate. Never pass
// application classes to this function in place of a portable snapshot.
function copyWire(value) {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value);
  if (Array.isArray(value)) return Array.from(value, copyWire);
  if (Object.hasOwn(value, '__proto__')) throw Error('unsupported object key');
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = copyWire(value[key]);
  return copy;
}

// The entire guest, including the author-facing primitives, runs unchanged in
// both VMs. It only receives activations; it never sees the World or history.
function install(
  program,
  portable,
  registry,
  configure,
  binary,
  direct,
  shadow,
  importWire,
  sdk,
  installResourceCalls
) {
  const wire =
    binary &&
    !importWire &&
    new globalThis.CBOR.Encoder({
      useRecords: false,
      variableMapSize: true,
      mapsAsObjects: true,
      int64AsNumber: true,
      tagUint8Array: false,
      copyBuffers: true,
    });
  // Copy the host view into the guest realm. Retained user values cannot
  // alias a bridge output buffer, even after the next WASM memory growth.
  function decode(input) {
    if (importWire) return importWire.input(input);
    if (direct) return input;
    if (!binary) return JSON.parse(input);
    return wire.decode(
      input instanceof Uint8Array ? input : new Uint8Array(input)
    );
  }
  const extensions = configure && registry(portable);
  const types = configure?.(extensions);
  const snapshot = extensions?.reduce ?? portable;
  let now;
  let nextId;
  let releases = 0;
  let result = null;
  let failure;
  let failed = false;
  let started = false;
  const waiting = new Map();
  const calls = [];
  const unwrap = (value) => {
    if (value?.$workflow === 'frame')
      throw new Error('Opaque frame requires its owning codec');
    if (value?.$workflow === 'null') return null;
    return extensions ? extensions.revive(value) : value;
  };
  // Parse inside the VM so structured arguments belong to its realm.
  const argument =
    globalThis.input === undefined
      ? undefined
      : unwrap(decode(globalThis.input));
  delete globalThis.input;

  function issue(call) {
    // A release has a new promise ID but reuses the held lock's ULID.
    if (call.Resource?.Release) releases++;
    calls.push(call);
    return nextId++;
  }

  function request(call) {
    const id = issue(call);
    return new Promise((resolve, reject) =>
      waiting.set(id, shadow ? { resolve, reject } : resolve)
    );
  }

  const step = (name, input) =>
    request({ Step: { name, input: snapshot(input) } });
  const duration = (ms) => (binary && ms > 0xffffffff ? BigInt(ms) : ms);
  const sleep = (delay_ms) =>
    request({ Sleep: { delay_ms: duration(delay_ms) } });
  const hook = (token) => request({ Hook: { token } });
  const retryingStep = (name, input, max_retries, delay_ms) =>
    request({
      RetryingStep: {
        name,
        input: snapshot(input),
        max_retries,
        delay_ms: duration(delay_ms),
      },
    });

  async function example() {
    const [a, b] = await Promise.all([step('lookup', 1), step('lookup', 2)]);
    await sleep(1000);
    return step('save', a * 100 + b + now);
  }

  globalThis[Symbol.for('WORKFLOW_USE_STEP')] = (name) => (input) =>
    step(name, input);
  globalThis[Symbol.for('WORKFLOW_SLEEP')] = sleep;
  const subscriptions = shadow?.({
    step,
    sleep,
    issue,
    request,
    snapshot,
    sdk,
    nextDraw: () => nextId - releases,
    protect: installResourceCalls?.({
      request,
      nextOperation: () => nextId,
      resolve: globalThis.resolveResource,
    }),
    generateToken: globalThis.generateToken,
  });
  delete globalThis.generateToken;
  delete globalThis.resolveResource;
  delete globalThis.streamId;
  const reportFailure = globalThis.reportFailure;
  delete globalThis.reportFailure;
  if (shadow) Date.now = () => now;

  function makeException({ name, message, lease }) {
    if (lease) {
      const Lost = globalThis[Symbol.for('@workflow/errors//LockLostError')];
      const { key, fencingToken } = lease;
      const leaseExpiresAt = new Date(lease.expires);
      return Lost
        ? new Lost(key, fencingToken, leaseExpiresAt)
        : Object.assign(Error(message), {
            key,
            fencingToken,
            leaseExpiresAt,
            reason: 'lease_expired',
          });
    }
    const ctor =
      name === 'FatalError'
        ? (globalThis[Symbol.for('@workflow/errors//FatalError')] ?? Error)
        : ({
            TypeError,
            RangeError,
            SyntaxError,
            ReferenceError,
            EvalError,
            URIError,
          }[name] ?? Error);
    return new ctor(message);
  }

  // Rebuild exceptions using the consuming realm's constructors. Only
  // tagged causes are exceptions: a thrown object can have any field names.
  function reviveFailure({ exception, thrown }) {
    if (!exception) return thrown;
    const { name, stack, cause, fatal } = exception;
    const error = makeException(exception);
    error.name = name;
    if (stack !== undefined) error.stack = stack;
    if (fatal !== undefined) error.fatal = fatal;
    if (cause !== undefined) error.cause = reviveFailure(cause);
    return error;
  }

  function settlement(id, rejected) {
    const target = waiting.get(id);
    if (!shadow) return target;
    if (!rejected) return (value) => target.resolve(sdk.restore(value));
    return (reason) => target.reject(reviveFailure(reason));
  }

  function start() {
    if (shadow) return program(...sdk.restore(argument));
    return program
      ? program(argument, { hook, retryingStep, types })
      : example();
  }

  globalThis.activate = (message) => {
    const { first_id, turn, rejected, hook_end, resource } =
      importWire?.activation
        ? importWire.activation(message)
        : decode(message).Activate;
    nextId = first_id;
    now = turn.now_ms;
    if (!started) {
      started = true;
      start().then(
        (value) => {
          // Wire null on a reply means "still blocked".
          result =
            value === null
              ? { $workflow: 'null' }
              : shadow
                ? sdk.project(value)
                : value;
        },
        (error) => {
          failed = true;
          failure = error;
        }
      );
    }
    for (const { id, value } of turn.jobs) {
      // Typed payloads expose a real null. Only timers have no value.
      const payload = unwrap(direct ? value : (value ?? undefined));
      if (subscriptions?.settle(id, payload, hook_end)) continue;
      settlement(id, rejected)(resource ?? payload);
      waiting.delete(id);
    }
  };

  globalThis.reply = () => {
    // Distinguish a rejected workflow from a failure in the host adapter
    // before forwarding the original thrown value to SDK error handling.
    if (failed) {
      if (importWire?.failure) return importWire.failure(failure);
      reportFailure?.();
      throw failure;
    }
    const reply = {
      Reply: { calls: calls.splice(0), result: snapshot(result) },
    };
    if (subscriptions) reply.Hooks = subscriptions.interest();
    if (direct) return reply;
    if (importWire) return importWire.reply(reply);
    return binary ? wire.encode([2, reply]) : JSON.stringify(reply);
  };
}

let cborSource;
function guestCodec() {
  const dist = dirname(createRequire(import.meta.url).resolve('cbor-x'));
  cborSource ??= readFileSync(join(dist, 'index-no-eval.min.js'), 'utf8');
  return cborSource;
}

export function compileGuest(
  program,
  configure,
  {
    handles = false,
    direct = handles,
    binary = !direct,
    shadow = false,
    bundle,
    guestBindings = '{}',
    hostCodec = false,
  } = {}
) {
  if (handles && !direct) throw new Error('Handles require typed calls');
  if (direct && binary) throw new Error('Choose one guest transport');
  if (hostCodec && (!binary || !shadow))
    throw Error('Shared codec requires a binary SDK guest');
  const prelude = binary && !hostCodec ? guestCodec() : '';
  const registration = configure
    ? `${registry.toString()},${configure.toString()}`
    : 'null,null';
  const runtime = shadow ? installShadow.toString() : 'null';
  // Keep hoisted bundle declarations out of the bridge's global slots.
  // For example, the Next workbench includes a function named `input`.
  // The Node workbench already has the SDK-compiled script. Evaluate it
  // separately so its filename and source-map offsets stay intact.
  const bundleScript = bundle instanceof Script ? bundle : undefined;
  const body = typeof bundle === 'string' ? `;(() => {\n${bundle}\n})();` : '';
  const values = guestValues(shadow, guestBindings);
  const render = (codec) =>
    `${prelude}\n;(${install.toString()})(${program?.toString() ?? 'null'}, ${portableValue.toString()}, ${registration}, ${binary}, ${direct}, ${runtime}, ${codec}, ${values});\n${body}`;
  const source = render(
    hostCodec
      ? `({
    input: ${copyWire},
    reply: value => [2, value],
    failure: failure => ({ failure }),
  })`
      : 'null'
  );
  return {
    source: hostCodec ? render(`(${quickWire})()`) : source,
    init: new Script(source, { filename: 'workflow-guest.js' }),
    bundleScript,
    binary,
    direct,
    hostCodec,
    handles,
    bundled: Boolean(bundle),
  };
}

function guestValues(shadow, guestBindings) {
  return shadow
    ? `(${sdkValues.toString()})(${guestBindings}),${installResources.toString()}`
    : 'null,null';
}

// Keep the numeric benchmark's direct string path as a transport control.
const reverseJoin = compileGuest(undefined, undefined, { binary: false });
const sequential = compileGuest(workflow, undefined, { binary: false });
const activate = new Script('activate(message)');
const importActivation = new Script(
  '{ const frame = message; delete globalThis.message; activate(frame); }',
  { filename: 'workflow-activation.js' }
);
const reply = new Script('reply()');
const bytecode = new WeakMap();
let webModules;

export function nodeGuest(
  prefix,
  program = prefix === undefined ? reverseJoin : sequential,
  onWorkflowError,
  generateToken
) {
  const context = createContext(
    {
      input: program.hostCodec ? prefix : portable(prefix, program.binary),
      generateToken,
      resolveResource: program.resolveResource,
      streamId: program.streamId,
      // Full workbench bundles define stream subclasses and URL schemas at
      // module scope, even for workflows that never use a stream.
      ...((program.bundled || program.streamId) && {
        Headers,
        TextEncoder,
        TextDecoder,
        TransformStream,
        DOMException,
        URL,
        URLSearchParams,
        atob,
        btoa,
      }),
    },
    { microtaskMode: 'afterEvaluate' }
  );
  program.init.runInContext(context);
  program.bundleScript?.runInContext(context);
  if (program.hostCodec) {
    function runValue(message) {
      context.message = message;
      importActivation.runInContext(context);
      const response = reply.runInContext(context);
      if (!Array.isArray(response)) {
        onWorkflowError?.();
        throw response.failure;
      }
      return copyWire(response);
    }
    return {
      engine: 'node',
      runValue,
      runBinary: (message) =>
        transfer.encode(runValue(transfer.decode(message))),
      dispose() {},
    };
  }
  return {
    engine: 'node',
    [program.binary ? 'runBinary' : 'runJSON'](message) {
      context.message = message;
      activate.runInContext(context);
      return reply.runInContext(context);
    },
    dispose() {},
  };
}

function quickInput(vm, prefix, program) {
  if (program.hostCodec) return vm.hostToHandle(prefix);
  if (program.direct) return vm.newNumber(prefix);
  const initial = portable(prefix, program.binary);
  return program.binary ? vm.newUint8Array(initial) : vm.newString(initial);
}

export function installQuickGuest(vm, prefix, program) {
  if (prefix !== undefined) {
    const input = quickInput(vm, prefix, program);
    input.consume((handle) => vm.global.setProp('input', handle));
  }
  // Code is immutable for a compiled guest and the WASM module is pinned.
  // Cache only bytecode, never a realm, application data or registered classes.
  let compiled = bytecode.get(program);
  if (!compiled) {
    compiled = vm.compile(program.source);
    bytecode.set(program, compiled);
  }
  vm.evalBytecode(compiled).dispose();
  // Preserve source map offsets by compiling the actual Next.js script
  // separately from the bootstrap, just like the SDK's Node script.
  if (program.quickScript) {
    const script = program.quickScript;
    let code = bytecode.get(script);
    if (!code) {
      code = vm.compile(script.source, script.filename);
      bytecode.set(script, code);
    }
    vm.evalBytecode(code).dispose();
  }
}

function quickTurn(message) {
  const { first_id, turn, rejected, hook_slot, hook_end, resource } =
    message.Activate;
  if (
    turn.jobs.length !== 1 ||
    rejected ||
    hook_slot !== undefined ||
    hook_end ||
    resource
  )
    return message;
  const [{ id, value }] = turn.jobs;
  return [first_id, turn.now_ms, id, value];
}

function quickReply(reply) {
  // Full replies start with the protocol version. The short form starts
  // with a step name, and never omits a live hook subscription.
  if (reply[0] === 2) return reply;
  const [name, input] = reply;
  if (typeof name !== 'string') throw Error('Invalid QuickJS reply');
  return [
    2,
    {
      Reply: { calls: [{ Step: { name, input } }], result: null },
      Hooks: { registrations: [], payloads: [], disposed: [] },
    },
  ];
}

export async function quickGuest(
  prefix,
  program = prefix === undefined ? reverseJoin : sequential,
  onWorkflowError,
  generateToken
) {
  if (program.streamId)
    webModules ??= ['encoding', 'url', 'headers'].map((name) => ({
      name,
      wasm: new WebAssembly.Module(
        readFileSync(require.resolve(`quickjs-wasi/${name}.so`))
      ),
    }));
  const vm = await QuickJS.create({
    wasm,
    extensions: program.streamId ? webModules : [],
  });
  try {
    if (onWorkflowError)
      vm.newFunction('reportFailure', () => {
        onWorkflowError();
        return vm.undefined;
      }).consume((fn) => vm.global.setProp('reportFailure', fn));
    if (program.streamId)
      vm.newFunction('streamId', (runId, namespace) =>
        vm.newString(
          program.streamId(
            runId.toString(),
            namespace?.isUndefined ? undefined : namespace?.toString()
          )
        )
      ).consume((fn) => vm.global.setProp('streamId', fn));
    if (program.resolveResource)
      vm.newFunction('resolveResource', (input) =>
        vm.newString(program.resolveResource(input.toString()))
      ).consume((fn) => vm.global.setProp('resolveResource', fn));
    if (generateToken)
      vm.newFunction('generateToken', (ordinal) =>
        vm.newString(generateToken(ordinal?.toNumber()))
      ).consume((fn) => vm.global.setProp('generateToken', fn));
    installQuickGuest(vm, prefix, program);
  } catch (error) {
    vm.dispose();
    throw error;
  }
  const apply = vm.global.getProp('activate');
  const finish = vm.global.getProp('reply');
  function run(handle) {
    handle.consume((input) =>
      vm.callFunction(apply, vm.undefined, input).dispose()
    );
    // QuickJS-WASI drains the entire queue when no job limit is given.
    vm.executePendingJobs();
    return vm.callFunction(finish, vm.undefined);
  }
  function dispose() {
    apply.dispose();
    finish.dispose();
    vm.dispose();
  }
  if (program.hostCodec) {
    function runValue(message) {
      const reply = run(vm.hostToHandle(quickTurn(message))).consume((handle) =>
        vm.dump(handle)
      );
      return quickReply(reply);
    }
    return {
      engine: 'quickjs',
      runValue,
      runBinary: (message) =>
        transfer.encode(runValue(transfer.decode(message))),
      dispose,
    };
  }
  return {
    engine: 'quickjs',
    [program.binary ? 'runBinary' : 'runJSON'](message) {
      const handle = program.binary
        ? vm.newUint8Array(message)
        : vm.newString(message);
      return run(handle).consume((s) =>
        program.binary ? s.toUint8Array() : s.toString()
      );
    },
    dispose,
  };
}
