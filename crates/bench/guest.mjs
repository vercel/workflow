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
    if (importWire) return importWire(input);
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
      decode(message).Activate;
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
    if (failed && importWire) return { failure };
    if (failed) {
      reportFailure?.();
      throw failure;
    }
    const reply = {
      Reply: { calls: calls.splice(0), result: snapshot(result) },
    };
    if (subscriptions) reply.Hooks = subscriptions.interest();
    if (direct) return reply;
    if (importWire) return [2, reply];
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
  if (hostCodec && (!binary || !bundle))
    throw Error('Shared Node codec requires a binary workflow bundle');
  const prelude = binary && !hostCodec ? guestCodec() : '';
  const registration = configure
    ? `${registry.toString()},${configure.toString()}`
    : 'null,null';
  const runtime = shadow ? installShadow.toString() : 'null';
  const codec = hostCodec ? copyWire.toString() : 'null';
  // Keep hoisted bundle declarations out of the bridge's global slots.
  // For example, the Next workbench includes a function named `input`.
  // The Node workbench already has the SDK-compiled script. Evaluate it
  // separately so its filename and source-map offsets stay intact.
  const bundleScript = bundle instanceof Script ? bundle : undefined;
  const body = typeof bundle === 'string' ? `;(() => {\n${bundle}\n})();` : '';
  const values = guestValues(shadow, guestBindings);
  const source = `${prelude}\n;(${install.toString()})(${program?.toString() ?? 'null'}, ${portableValue.toString()}, ${registration}, ${binary}, ${direct}, ${runtime}, ${codec}, ${values});\n${body}`;
  return {
    source,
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

export function installQuickGuest(vm, prefix, program) {
  if (program.hostCodec) throw Error('Shared codec requires a Node guest');
  const initial = program.direct ? prefix : portable(prefix, program.binary);
  if (initial !== undefined) {
    const input = program.direct
      ? vm.newNumber(initial)
      : program.binary
        ? vm.newUint8Array(initial)
        : vm.newString(initial);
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
  return {
    engine: 'quickjs',
    [program.binary ? 'runBinary' : 'runJSON'](message) {
      const handle = program.binary
        ? vm.newUint8Array(message)
        : vm.newString(message);
      handle.consume((input) =>
        vm.callFunction(apply, vm.undefined, input).dispose()
      );
      while (vm.executePendingJobs() > 0) {
        // Drain only after all the resolutions for this turn are visible.
      }
      return vm
        .callFunction(finish, vm.undefined)
        .consume((s) => (program.binary ? s.toUint8Array() : s.toString()));
    },
    dispose() {
      apply.dispose();
      finish.dispose();
      vm.dispose();
    },
  };
}
