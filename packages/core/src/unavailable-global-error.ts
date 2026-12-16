import { ERROR_SLUGS, formatErrorMessageWithDetails } from '@workflow/errors';

type ErrorSlug = (typeof ERROR_SLUGS)[keyof typeof ERROR_SLUGS];

interface Remedy {
  hint: string;
  slug?: ErrorSlug;
}

export const WORKFLOW_GLOBALS_URL =
  'https://workflow-sdk.dev/docs/api-reference/workflow-globals';

const MOVE_TO_STEP =
  'Move the code that uses it into a "use step" function. If a dependency uses it as soon as it is imported, import that dependency from step code only.';

const TIMER_REMEDY: Remedy = {
  hint: 'Timers are not available in workflow functions. Use "sleep" from "workflow" to wait.',
  slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
};

const COMMONJS_REMEDY: Remedy = {
  hint: `Workflow bundles are not CommonJS modules. ${MOVE_TO_STEP}`,
  slug: ERROR_SLUGS.NODE_JS_MODULE_IN_WORKFLOW,
};

/**
 * Globals of the Node.js runtime that one or both workflow engines (node:vm,
 * QuickJS) leave undefined, with the generic remedy unless one is listed in
 * {@link SPECIFIC_REMEDIES}.
 *
 * A name on this list that an engine does provide never reaches the lookup:
 * only a `ReferenceError` the engine threw for a missing binding does.
 */
const NODE_GLOBALS = new Set([
  'Atomics',
  'Blob',
  'BroadcastChannel',
  'ByteLengthQueuingStrategy',
  'CloseEvent',
  'CompressionStream',
  'CountQueuingStrategy',
  'Crypto',
  'CryptoKey',
  'CustomEvent',
  'DecompressionStream',
  'Event',
  'EventTarget',
  'File',
  'FinalizationRegistry',
  'FormData',
  'MessageChannel',
  'MessageEvent',
  'MessagePort',
  'Navigator',
  'Performance',
  'PerformanceEntry',
  'PerformanceMark',
  'PerformanceMeasure',
  'PerformanceObserver',
  'PerformanceObserverEntryList',
  'PerformanceResourceTiming',
  'ReadableByteStreamController',
  'ReadableStreamBYOBReader',
  'ReadableStreamBYOBRequest',
  'ReadableStreamDefaultController',
  'ReadableStreamDefaultReader',
  'SubtleCrypto',
  'TextDecoderStream',
  'TextEncoderStream',
  'TransformStreamDefaultController',
  'URLPattern',
  'WeakRef',
  'WebAssembly',
  'WebSocket',
  'WritableStreamDefaultController',
  'WritableStreamDefaultWriter',
  'navigator',
  'performance',
  'queueMicrotask',
]);

const SPECIFIC_REMEDIES: Record<string, Remedy> = {
  Buffer: {
    hint: `"Buffer" is a Node.js API that workflow functions do not provide. Use Uint8Array, which has toBase64(), fromBase64(), toHex() and fromHex() in workflow functions, or move the code that uses Buffer into a "use step" function.\nSee ${WORKFLOW_GLOBALS_URL}`,
  },
  global: {
    hint: 'Workflow functions have no "global". Use "globalThis" instead.',
  },
  fetch: {
    hint: 'Use "fetch" from "workflow", which runs the request as a step.',
    slug: ERROR_SLUGS.FETCH_IN_WORKFLOW_FUNCTION,
  },
  setTimeout: TIMER_REMEDY,
  setInterval: TIMER_REMEDY,
  setImmediate: TIMER_REMEDY,
  clearTimeout: TIMER_REMEDY,
  clearInterval: TIMER_REMEDY,
  clearImmediate: TIMER_REMEDY,
  require: COMMONJS_REMEDY,
  module: COMMONJS_REMEDY,
  exports: COMMONJS_REMEDY,
  __dirname: COMMONJS_REMEDY,
  __filename: COMMONJS_REMEDY,
};

/**
 * The message both engines give a `ReferenceError` for a missing binding:
 * V8 (node:vm) and QuickJS-ng both say `<name> is not defined`.
 */
const NOT_DEFINED = /^([A-Za-z_$][\w$]*) is not defined$/;

function remedyFor(name: string): Remedy | undefined {
  if (Object.hasOwn(SPECIFIC_REMEDIES, name)) return SPECIFIC_REMEDIES[name];
  if (!NODE_GLOBALS.has(name)) return undefined;
  return {
    hint: `"${name}" is a Node.js global that workflow functions do not provide. ${MOVE_TO_STEP}\nSee ${WORKFLOW_GLOBALS_URL}`,
  };
}

/**
 * The message for an error that names a Node.js global the workflow sandbox
 * does not provide (`EventTarget is not defined`), or `undefined` for any
 * other error. The message keeps the engine's text as its first line and adds
 * what to do instead.
 */
export function unavailableGlobalMessage(
  name: unknown,
  message: unknown
): string | undefined {
  if (name !== 'ReferenceError' || typeof message !== 'string') return;
  const missing = NOT_DEFINED.exec(message)?.[1];
  if (missing === undefined) return;
  const remedy = remedyFor(missing);
  if (!remedy) return;
  return formatErrorMessageWithDetails(message, remedy);
}

/**
 * V8 renders `<name>: <message>` into the stack when the error is created:
 * first, or after the source line and caret it prepends to an error thrown
 * while a script evaluates.
 */
function replaceStackHeader(
  stack: string,
  header: string,
  replacement: string
): string {
  const lines = stack.split('\n');
  const index = lines.indexOf(header);
  if (index === -1) return stack;
  lines[index] = replacement;
  return lines.join('\n');
}

/**
 * Rewrites, in place, the message of a `ReferenceError` that names a Node.js
 * global the workflow sandbox does not provide, so the run's failure says to
 * move the code into a step instead of only `EventTarget is not defined`.
 * The error keeps its class and every other property. Any other value is left
 * as it is.
 */
export function annotateUnavailableGlobalError(error: unknown): void {
  if (typeof error !== 'object' || error === null) return;
  const { name, message } = error as { name?: unknown; message?: unknown };
  const rewritten = unavailableGlobalMessage(name, message);
  if (rewritten === undefined) return;
  try {
    const target = error as { message: string; stack?: unknown };
    // Read `stack` before mutating `message`: V8 formats `Error.prototype.stack`
    // lazily on first access from `this.name` and `this.message`, so reading it
    // afterwards would already include the hint and `replaceStackHeader` would
    // match line 0 and insert a second copy.
    const stack = target.stack;
    target.message = rewritten;
    if (typeof stack === 'string') {
      target.stack = replaceStackHeader(
        stack,
        `${name}: ${message}`,
        `${name}: ${rewritten}`
      );
    }
  } catch {
    // A frozen error keeps the engine's message.
  }
}
