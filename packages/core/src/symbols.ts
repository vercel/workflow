export const WORKFLOW_USE_STEP = Symbol.for('WORKFLOW_USE_STEP');
export const WORKFLOW_SET_ATTRIBUTES = Symbol.for('WORKFLOW_SET_ATTRIBUTES');
export const WORKFLOW_CREATE_HOOK = Symbol.for('WORKFLOW_CREATE_HOOK');
export const WORKFLOW_SLEEP = Symbol.for('WORKFLOW_SLEEP');
export const WORKFLOW_RATE_LIMIT = Symbol.for('WORKFLOW_RATE_LIMIT');
export const WORKFLOW_LOCK = Symbol.for('WORKFLOW_LOCK');
export const WORKFLOW_CONTEXT = Symbol.for('WORKFLOW_CONTEXT');
export const WORKFLOW_GET_STREAM_ID = Symbol.for('WORKFLOW_GET_STREAM_ID');
export const STABLE_ULID = Symbol.for('WORKFLOW_STABLE_ULID');
export const STREAM_NAME_SYMBOL = Symbol.for('WORKFLOW_STREAM_NAME');
export const STREAM_TYPE_SYMBOL = Symbol.for('WORKFLOW_STREAM_TYPE');
export const STREAM_FRAMING_SYMBOL = Symbol.for('WORKFLOW_STREAM_FRAMING');
/**
 * Stamped on a real `WritableStream` (the user-visible `serialize.writable`
 * returned from a step-side reviver or step-context `getWritable()`) to
 * record the `runId` of the workflow run that owns the underlying server
 * stream. Used together with `STREAM_NAME_SYMBOL`.
 *
 * When `getExternalReducers.WritableStream` (the dehydration path used by
 * `start()`) sees both symbols on a writable, it includes the `runId` in
 * the descriptor it emits. The child run's step-side reviver then opens
 * a server writable against the original `(runId, name)` and resolves
 * that run's encryption key directly, so the child's writes land on
 * the parent's stream as-is, with no client process in the loop. That
 * keeps the forwarding alive for the full lifetime of the child run,
 * not just for the parent step that initiated `start()`.
 */
export const STREAM_SERVER_RUN_ID_SYMBOL = Symbol.for(
  'WORKFLOW_STREAM_SERVER_RUN_ID'
);
/**
 * Stamped alongside `STREAM_SERVER_RUN_ID_SYMBOL` when the deployment that
 * owns a forwarded writable stream is known. Cross-deployment consumers use
 * it to resolve the owning run's encryption key without loading the run first.
 */
export const STREAM_SERVER_DEPLOYMENT_ID_SYMBOL = Symbol.for(
  'WORKFLOW_STREAM_SERVER_DEPLOYMENT_ID'
);
/**
 * Stamped alongside `STREAM_SERVER_RUN_ID_SYMBOL` with the owning run's
 * X25519 public key (base64), when the run has one.
 *
 * This is what lets a forwarded writable be written to across a deployment
 * boundary at zero cost. The owning run derives its own public key locally
 * when it creates the stream, so the key travels inside the serialized
 * descriptor; a child on another deployment can then seal frames immediately.
 * Without it the child would have to either fetch the owning run or fetch its
 * symmetric key from the API, the round trip this whole mechanism exists to
 * avoid.
 */
export const STREAM_SERVER_PUBLIC_KEY_SYMBOL = Symbol.for(
  'WORKFLOW_STREAM_SERVER_PUBLIC_KEY'
);
/**
 * Stamped on a `WorkflowServerWritableStream` instance to expose its
 * durability barrier: `() => Promise<void>` that resolves once every accepted
 * chunk has durably reached the server (nothing buffered, nothing in flight)
 * and rejects if any dispatch failed.
 *
 * The sink acks `write()` on buffer entry (group-commit batching), so
 * durability tracking lives here instead: `flushablePipe` feature-detects
 * this and awaits it before resolving its lock-release completion, keeping
 * the invariant that a step cannot complete while stream data is still
 * client-side. Sinks without it are fully durable per `write()` already.
 */
export const STREAM_DRAIN_SYMBOL = Symbol.for('WORKFLOW_STREAM_DRAIN');

/** Release idle sink transport resources without closing or invalidating it. */
export const STREAM_RELEASE_SYMBOL = Symbol.for('WORKFLOW_STREAM_RELEASE');

export const BODY_INIT_SYMBOL = Symbol.for('BODY_INIT');
export const WEBHOOK_RESPONSE_WRITABLE = Symbol.for(
  'WEBHOOK_RESPONSE_WRITABLE'
);

/**
 * Symbol used to store the class registry on globalThis in workflow mode.
 * This allows the deserializer to find classes by classId in the VM context.
 */
export const WORKFLOW_CLASS_REGISTRY = Symbol.for('workflow-class-registry');

export const ABORT_STREAM_NAME = Symbol.for('WORKFLOW_ABORT_STREAM_NAME');
export const ABORT_HOOK_TOKEN = Symbol.for('WORKFLOW_ABORT_HOOK_TOKEN');
export const ABORT_CORRELATION_ID = Symbol.for('WORKFLOW_ABORT_CORRELATION_ID');
export const ABORT_LISTENER_ATTACHED = Symbol.for(
  'WORKFLOW_ABORT_LISTENER_ATTACHED'
);
export const ABORT_READER_CANCEL = Symbol.for('WORKFLOW_ABORT_READER_CANCEL');
export const WORKFLOW_TRACKED_PROMISE = Symbol.for(
  'workflow.experimental.trackedPromise'
);
export const WORKFLOW_TRACKED_HOOK = Symbol.for(
  'workflow.experimental.trackedHook'
);
export const WORKFLOW_TRACKED_HOOK_ITER = Symbol.for(
  'workflow.experimental.trackedHookIter'
);
export const NODE_CONTINUATION_PROGRAMS = Symbol.for(
  'workflow.experimental.nodeContinuationPrograms'
);
export const NODE_CONTINUATION_CLOSURES = Symbol.for(
  'workflow.experimental.nodeContinuationClosures'
);
export const NODE_CONTINUATION_CLASSES = Symbol.for(
  'workflow.experimental.nodeContinuationClasses'
);
export const NODE_CONTINUATION_ASYNC_GEN = Symbol.for(
  'workflow.experimental.nodeContinuationAsyncGen'
);
export const NODE_CONTINUATION_BOUND = Symbol.for(
  'workflow.experimental.nodeContinuationBound'
);
export const WORKFLOW_ZOD_FROM_JSON_SCHEMA = Symbol.for(
  'workflow.experimental.zodFromJSONSchema'
);
