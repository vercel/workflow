import { parseDurationToDate, pluralize } from '@workflow/utils';

import type { StringValue } from 'ms';
import { RUN_ERROR_CODES } from './error-codes.js';

// Note: `Ansi` helpers live under the `@workflow/errors/ansi` subpath so the
// main entry point doesn't pull `chalk` (and its ESM machinery) into every
// consumer; most places that `import from '@workflow/errors'` only want the
// error classes and never render framed messages.

const BASE_URL = 'https://workflow-sdk.dev/err';

/**
 * @internal
 * Check if a value is an Error without relying on Node.js utilities.
 * This is needed for error classes that can be used in VM contexts where
 * Node.js imports are not available.
 */
function isError(value: unknown): value is { name: string; message: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    'message' in value
  );
}

/**
 * @internal
 * Compose a framed-detail body for an error message, using the same `╰▶` /
 * `├▶` box-drawing structure used by `ContextViolationError` (in
 * `@workflow/core`), so every error class with a hint or docs slug
 * renders consistently:
 *
 *     <title>
 *     ├▶ hint: <hint>
 *     ╰▶ docs: https://workflow-sdk.dev/err/<slug>
 *
 * Plain text only, no ANSI here, since `@workflow/errors`'s main entry
 * stays chalk-free. The runtime logger renders the same chars with
 * dim styling at log time.
 *
 * Returns only `title` when there are no details to frame. Multi-line
 * detail values are indented under their branch so the tree stays
 * readable.
 */
function appendFramedDetails(
  title: string,
  details: ReadonlyArray<{ label: 'hint' | 'docs'; value: string }>
): string {
  if (details.length === 0) return title;
  const lines = [title];
  details.forEach((detail, index) => {
    const isLast = index === details.length - 1;
    const head = isLast ? '╰▶ ' : '├▶ ';
    const cont = isLast ? '   ' : '│  ';
    const text = `${detail.label}: ${detail.value}`;
    text.split('\n').forEach((line, i) => {
      lines.push(`${i === 0 ? head : cont}${line}`);
    });
  });
  return lines.join('\n');
}

function buildFramedDetails(
  hint: string | undefined,
  slug: ErrorSlug | undefined
): ReadonlyArray<{ label: 'hint' | 'docs'; value: string }> {
  const out: Array<{ label: 'hint' | 'docs'; value: string }> = [];
  if (hint) out.push({ label: 'hint', value: hint });
  if (slug) out.push({ label: 'docs', value: `${BASE_URL}/${slug}` });
  return out;
}

/**
 * @internal
 * Format an error message with framed `hint:` / `docs:` details, for errors
 * raised as plain classes (e.g. `FatalError`) that can't take a slug.
 */
export function formatErrorMessageWithDetails(
  title: string,
  details: { hint?: string; slug?: ErrorSlug }
): string {
  return appendFramedDetails(
    title,
    buildFramedDetails(details.hint, details.slug)
  );
}

/**
 * @internal
 * Shared remediation text for runs that outgrow the default event-count
 * ceiling or replay budget. QuickJS runs with snapshotting are exempt from
 * the default ceiling, and resume from a snapshot instead of replaying the
 * full event log.
 */
export const QUICKJS_SNAPSHOT_REMEDIATION =
  'Run long-running workflows on the QuickJS VM with snapshotting by setting WORKFLOW_VM=quickjs ' +
  'in the environment that starts runs. Snapshotted QuickJS runs resume without replaying the full ' +
  'event log and are exempt from the default per-run event limit. Runs keep the VM they started with.';

/**
 * @internal
 * All the slugs of the errors used for documentation links.
 */
export const ERROR_SLUGS = {
  NODE_JS_MODULE_IN_WORKFLOW: 'node-js-module-in-workflow',
  START_INVALID_WORKFLOW_FUNCTION: 'start-invalid-workflow-function',
  SERIALIZATION_FAILED: 'serialization-failed',
  WEBHOOK_INVALID_RESPOND_WITH_VALUE: 'webhook-invalid-respond-with-value',
  WEBHOOK_RESPONSE_NOT_SENT: 'webhook-response-not-sent',
  FETCH_IN_WORKFLOW_FUNCTION: 'fetch-in-workflow',
  TIMEOUT_FUNCTIONS_IN_WORKFLOW: 'timeout-in-workflow',
  HOOK_CONFLICT: 'hook-conflict',
  HOOK_FORCE_CLAIMED: 'hook-force-claimed',
  RATE_LIMIT_MAX_WAIT: 'rate-limit-max-wait',
  LOCK_WAITLIST_FULL: 'lock-waitlist-full',
  LOCK_LOST: 'lock-lost',
  LOCK_CONCURRENCY_TOO_HIGH: 'lock-concurrency-too-high',
  LOCK_FAILED: 'lock-failed',
  LOCK_WAIT: 'lock-wait',
  CORRUPTED_EVENT_LOG: 'corrupted-event-log',
  REPLAY_DIVERGENCE: 'replay-divergence',
  STEP_NOT_REGISTERED: 'step-not-registered',
  WORKFLOW_NOT_REGISTERED: 'workflow-not-registered',
  RUNTIME_DECRYPTION_FAILED: 'runtime-decryption-failed',
  DEPLOYMENT_MISMATCH: 'deployment-mismatch',
  MAX_EVENTS_EXCEEDED: 'max-events-exceeded',
  REPLAY_TIMEOUT: 'replay-timeout',
} as const;

type ErrorSlug = (typeof ERROR_SLUGS)[keyof typeof ERROR_SLUGS];

interface WorkflowErrorOptions extends ErrorOptions {
  /**
   * The slug of the error. This will be used to generate a link to the error documentation.
   */
  slug?: ErrorSlug;
}

/**
 * The base class for all Workflow-related errors.
 *
 * This error is thrown by the Workflow SDK when internal operations fail.
 * You can use this class with `instanceof` to catch any Workflow SDK error.
 *
 * @example
 * ```ts
 * try {
 *   await getRun(runId);
 * } catch (error) {
 *   if (error instanceof WorkflowError) {
 *     console.error('Workflow SDK error:', error.message);
 *   }
 * }
 * ```
 */
export class WorkflowError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: WorkflowErrorOptions) {
    const msgDocs = appendFramedDetails(
      message,
      buildFramedDetails(undefined, options?.slug)
    );
    super(msgDocs, { cause: options?.cause });
    // Only set `cause` when actually provided. Assigning `undefined`
    // unconditionally makes `cause` an enumerable own property, which
    // pollutes `util.inspect(err)` output with `{ cause: undefined, … }`
    // on every no-cause subclass. The `super(...)` call above already
    // conditionally sets non-enumerable `.cause` when `options.cause`
    // is provided.
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }

    if (options?.cause instanceof Error) {
      this.stack = `${this.stack}\nCaused by: ${options.cause.stack}`;
    }
  }

  static is(value: unknown): value is WorkflowError {
    return isError(value) && value.name === 'WorkflowError';
  }
}

/**
 * Thrown when a world (storage backend) operation fails unexpectedly.
 *
 * This is the catch-all error for world implementations. Specific,
 * well-known failure modes have dedicated error types (e.g.
 * EntityConflictError, RunExpiredError, ThrottleError). This error
 * covers everything else: validation failures, missing entities
 * without a dedicated type, or unexpected HTTP errors from world-vercel.
 */
export class WorkflowWorldError extends WorkflowError {
  status?: number;
  code?: string;
  url?: string;
  /** Retry-After value in seconds, present on 429 and 425 responses */
  retryAfter?: number;
  /**
   * The offending argument, present on client-side validation failures
   * (`code: 'INVALID_ARGUMENT'`). Lets a caller correct the specific
   * parameter without parsing the message.
   */
  field?: string;
  /**
   * Why the World gave `code`, when it says. For
   * `START_HOOK_ADMISSION_REJECTED`: `invalid`, `expired`, `token_mismatch`,
   * `ordinary_run` or `disabled`; for `START_HOOK_ADMISSION_DISABLED`:
   * `disabled`.
   */
  reason?: string;

  constructor(
    message: string,
    options?: {
      status?: number;
      url?: string;
      code?: string;
      retryAfter?: number;
      field?: string;
      reason?: string;
      cause?: unknown;
    }
  ) {
    super(message, {
      cause: options?.cause,
    });
    this.name = 'WorkflowWorldError';
    this.status = options?.status;
    this.code = options?.code;
    this.url = options?.url;
    this.retryAfter = options?.retryAfter;
    this.field = options?.field;
    this.reason = options?.reason;
  }

  static is(value: unknown): value is WorkflowWorldError {
    return isError(value) && value.name === 'WorkflowWorldError';
  }
}

/**
 * `WorkflowWorldError.code` for a `start({ hook })` request the World will
 * never admit: an invalid start Hook, a retention beyond the World's limit, a
 * candidate too old to be created, or a candidate refused while admission was
 * switched off and recorded as refused. Permanent, so the queued copy of the
 * candidate stops retrying on it.
 */
export const START_HOOK_ADMISSION_REJECTED = 'START_HOOK_ADMISSION_REJECTED';

/**
 * `WorkflowWorldError.code` for a `start({ hook })` request answered while
 * admission is switched off on the backend, with no decision recorded for the
 * candidate. Not final: once admission is back on, another copy of the same
 * candidate can still be admitted. `start()` reports it as
 * `WorkflowStartError`, and the candidate's queued copy is redelivered rather
 * than acknowledged.
 */
export const START_HOOK_ADMISSION_DISABLED = 'START_HOOK_ADMISSION_DISABLED';

/**
 * `WorkflowWorldError.code` for a `run_cancelled` that reached a
 * `start({ hook })` candidate the World admitted but never created a run for.
 * The World fenced it, so no copy can create it any more, and released its
 * token as for an ended run. `cancel()` treats it as cancelled.
 */
export const START_HOOK_CANDIDATE_CANCELLED = 'START_HOOK_CANDIDATE_CANCELLED';

/** Which half of `start({ hook })` could not be confirmed. */
export type WorkflowStartStage = 'queue' | 'admission';

/**
 * Thrown when `start()` with a `hook` cannot confirm whether its candidate run
 * was queued (`stage: 'queue'`) or admitted (`stage: 'admission'`). The outcome
 * is unknown, not failed: the candidate may still become the run that owns the
 * token. `runId` identifies the candidate for inspection.
 *
 * Safe to retry while the token is held: if the first candidate was admitted
 * and still holds the token, the retry throws `HookConflictError` naming it;
 * if it was not admitted, the retry's candidate becomes the owner. The token
 * is held until the owner ends, then for any `minRetention`,
 * unless the owner disposes its start Hook first, which releases it at once
 * (see "Take care with the start Hook's lifecycle" in the `start()` docs). A
 * retry after the token is released is admitted as a new run, so set a
 * retention that covers the retry window, and keep the start Hook open, when
 * a repeat must never run. Inside a workflow, the
 * `start()` step retries it like any other transient failure.
 *
 * Use the static `WorkflowStartError.is()` method for type-safe checking in
 * catch blocks.
 */
export class WorkflowStartError extends WorkflowError {
  /** The candidate run's ID. */
  readonly runId: string;
  /** The step whose outcome could not be confirmed. */
  readonly stage: WorkflowStartStage;
  constructor(runId: string, stage: WorkflowStartStage, cause?: unknown) {
    const causeMessage = isError(cause)
      ? cause.message
      : cause === undefined
        ? 'unknown error'
        : String(cause);
    super(
      `Could not confirm whether workflow run "${runId}" was ${
        stage === 'queue' ? 'queued' : 'admitted'
      }: ${causeMessage}. Retrying with the same hook token is safe while the token is held: it never admits a second run while the first one holds it.`,
      { cause }
    );
    this.name = 'WorkflowStartError';
    this.runId = runId;
    this.stage = stage;
  }

  static is(value: unknown): value is WorkflowStartError {
    return isError(value) && value.name === 'WorkflowStartError';
  }
}

/**
 * @internal
 * The environment variable a deployment sets to opt into dynamic workflows.
 * Mirrors `DYNAMIC_WORKFLOWS_ENV` in `@workflow/core`, which this package
 * cannot import.
 */
const DYNAMIC_WORKFLOWS_ENV_VAR = 'WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS';

const DYNAMIC_WORKFLOWS_DOCS_URL =
  'https://workflow-sdk.dev/docs/advanced/dynamic-workflows#enabling-dynamic-workflows';

/**
 * @internal
 * The fix-it hint carried by every {@link DynamicWorkflowsNotEnabledError}.
 * Exported so presentation layers (e.g. `describeError` in `@workflow/core`)
 * repeat the same instructions instead of drifting from them.
 */
export const DYNAMIC_WORKFLOWS_NOT_ENABLED_HINT = `Set the ${DYNAMIC_WORKFLOWS_ENV_VAR}=1 environment variable on your project, then redeploy (or restart your dev server) so the new value takes effect.`;

/**
 * Thrown when a dynamic workflow is started or delivered on a deployment that
 * has not opted into dynamic workflows with the
 * `WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS` environment variable.
 *
 * This is a configuration problem in the user's project, not an SDK failure,
 * so it is deliberately **not** a `WorkflowRuntimeError`: when a run fails
 * on it (for example because `start()` refused inside a step and the
 * workflow did not catch it), the run is recorded as `USER_ERROR` rather
 * than `RUNTIME_ERROR`.
 *
 * `fatal` is set because the refusal is deterministic: a step that calls
 * `start()` fails straight away instead of spending its retry budget on the
 * same refusal. See `FatalError.is()`.
 *
 * Use the static `DynamicWorkflowsNotEnabledError.is()` method for
 * type-safe checking in catch blocks. It is a name-based check, so it also
 * recognizes the error after it crosses a step boundary or VM realm.
 */
export class DynamicWorkflowsNotEnabledError extends WorkflowError {
  readonly fatal = true;

  /**
   * @param message - What was refused, e.g. that `start()` created no run.
   *   The fix-it hint and a docs link are appended to it.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(
      appendFramedDetails(message, [
        { label: 'hint', value: DYNAMIC_WORKFLOWS_NOT_ENABLED_HINT },
        { label: 'docs', value: DYNAMIC_WORKFLOWS_DOCS_URL },
      ]),
      { cause: options?.cause }
    );
    this.name = 'DynamicWorkflowsNotEnabledError';
  }

  static is(value: unknown): value is DynamicWorkflowsNotEnabledError {
    return isError(value) && value.name === 'DynamicWorkflowsNotEnabledError';
  }
}

/**
 * Thrown when a workflow run fails during execution.
 *
 * This error indicates that the workflow encountered a fatal error and cannot
 * continue. It is thrown when awaiting `run.returnValue` on a run whose status
 * is `'failed'`. The `cause` property contains the underlying error with its
 * message, stack trace, and optional error code.
 *
 * Use the static `WorkflowRunFailedError.is()` method for type-safe checking
 * in catch blocks.
 *
 * @example
 * ```ts
 * import { WorkflowRunFailedError } from "workflow/internal/errors";
 *
 * try {
 *   const result = await run.returnValue;
 * } catch (error) {
 *   if (WorkflowRunFailedError.is(error)) {
 *     console.error(`Run ${error.runId} failed:`, error.cause.message);
 *   }
 * }
 * ```
 */
export class WorkflowRunFailedError extends WorkflowError {
  /**
   * `failed` is terminal, and a run's terminal state is immutable. This error
   * is only ever thrown after a *successful* read of such a run, so re-running
   * the read returns the same record and throws the same error. Marking it
   * non-retryable is what stops the step executor from spending a retry budget
   * on that when the read happens inside a step — a parent awaiting a child's
   * `returnValue` — and then replacing this error with its retry-exhaustion
   * wrapper. A read that *fails* throws something else and stays retryable.
   * See `FatalError.is()`.
   */
  fatal = true;
  runId: string;
  /**
   * The high-level error category (e.g. USER_ERROR, RUNTIME_ERROR) for the
   * failed run, from the run_failed event's `errorCode` field.
   */
  errorCode?: string;
  /**
   * The original thrown value from the failed workflow run, hydrated through
   * the workflow serialization pipeline. Preserves the original type identity
   * (Error subclasses, FatalError, custom classes with WORKFLOW_SERIALIZE, etc.)
   * and custom properties (cause chains, etc.).
   *
   * Note: any JavaScript value can be thrown, so this is typed as `unknown`.
   * Typical values are Error instances, but strings, objects, etc. are also
   * possible.
   */
  declare cause: unknown;

  constructor(
    runId: string,
    error: unknown,
    options: { errorCode?: string } = {}
  ) {
    // Derive a human-readable message from the hydrated thrown value.
    const message =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : error && typeof error === 'object' && 'message' in error
            ? String((error as { message: unknown }).message)
            : 'Unknown error';

    super(`Workflow run "${runId}" failed: ${message}`, {
      cause: error,
    });
    this.name = 'WorkflowRunFailedError';
    this.runId = runId;
    if (options.errorCode !== undefined) {
      this.errorCode = options.errorCode;
    }
  }

  static is(value: unknown): value is WorkflowRunFailedError {
    return isError(value) && value.name === 'WorkflowRunFailedError';
  }
}

/**
 * Thrown when attempting to get results from an incomplete workflow run.
 *
 * This error occurs when you try to access the result of a workflow
 * that is still running or hasn't completed yet.
 */
export class WorkflowRunNotCompletedError extends WorkflowError {
  runId: string;
  status: string;

  constructor(runId: string, status: string) {
    super(`Workflow run "${runId}" has not completed`, {});
    this.name = 'WorkflowRunNotCompletedError';
    this.runId = runId;
    this.status = status;
  }

  static is(value: unknown): value is WorkflowRunNotCompletedError {
    return isError(value) && value.name === 'WorkflowRunNotCompletedError';
  }
}

/**
 * Thrown when the Workflow runtime encounters an internal error.
 *
 * This error indicates an issue with workflow execution, such as
 * serialization failures, starting an invalid workflow function, or
 * other runtime problems.
 */
export class WorkflowRuntimeError extends WorkflowError {
  constructor(message: string, options?: WorkflowErrorOptions) {
    super(message, {
      ...options,
    });
    this.name = 'WorkflowRuntimeError';
  }

  static is(value: unknown): value is WorkflowRuntimeError {
    return isError(value) && value.name === 'WorkflowRuntimeError';
  }
}

/**
 * Thrown when the persisted workflow event log cannot be replayed because it
 * contains orphaned, duplicate, or mismatched events.
 *
 * This is a runtime/infrastructure failure rather than user code throwing.
 * When this reaches run failure handling, it is recorded with the distinct
 * `CORRUPTED_EVENT_LOG` code so worlds and backends can track it separately
 * from generic runtime failures.
 */
export class CorruptedEventLogError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, {
      ...options,
      slug: ERROR_SLUGS.CORRUPTED_EVENT_LOG,
    });
    this.name = 'CorruptedEventLogError';
  }

  static is(value: unknown): value is CorruptedEventLogError {
    return isError(value) && value.name === 'CorruptedEventLogError';
  }
}

/**
 * Thrown when the current workflow replay cannot follow the path described by
 * the recorded event log. A single divergence does not prove that the
 * persisted history is invalid: a subsequent replay may observe or schedule
 * work correctly, so the runtime may redeliver before declaring corruption.
 */
export class ReplayDivergenceError extends WorkflowRuntimeError {
  readonly eventId: string;

  constructor(message: string, options: ErrorOptions & { eventId: string }) {
    super(message, {
      ...options,
      slug: ERROR_SLUGS.REPLAY_DIVERGENCE,
    });
    this.name = 'ReplayDivergenceError';
    this.eventId = options.eventId;
  }

  static is(value: unknown): value is ReplayDivergenceError {
    return (
      isError(value) &&
      value.name === 'ReplayDivergenceError' &&
      typeof (value as { eventId?: unknown }).eventId === 'string'
    );
  }
}

/**
 * Thrown when a run's event log reaches the server-supplied per-run event
 * ceiling. Classified as `MAX_EVENTS_EXCEEDED` (see `classifyRunError`).
 */
export class MaxEventsExceededError extends WorkflowError {
  /**
   * The events the runtime counted. A lower bound on the log's size when
   * {@link eventCountIsLowerBound} is set: the runtime stopped reading the
   * log once it held the limit.
   */
  readonly eventCount: number;
  readonly limit: number;
  readonly eventCountIsLowerBound: boolean;

  constructor(
    eventCount: number,
    limit: number,
    options?: WorkflowErrorOptions & { eventCountIsLowerBound?: boolean }
  ) {
    const eventCountIsLowerBound = options?.eventCountIsLowerBound === true;
    // Frame hint + docs here (instead of passing `slug` through) so the
    // hint sits above the docs link.
    super(
      formatErrorMessageWithDetails(
        eventCountIsLowerBound
          ? `Workflow exceeded the maximum of ${limit} events per run (its event log holds at least ${eventCount} events)`
          : `Workflow exceeded the maximum of ${limit} events per run`,
        {
          hint: `${QUICKJS_SNAPSHOT_REMEDIATION} Alternatively, split the work into child workflows.`,
          slug: options?.slug ?? ERROR_SLUGS.MAX_EVENTS_EXCEEDED,
        }
      ),
      { cause: options?.cause }
    );
    this.name = 'MaxEventsExceededError';
    this.eventCount = eventCount;
    this.limit = limit;
    this.eventCountIsLowerBound = eventCountIsLowerBound;
  }

  static is(value: unknown): value is MaxEventsExceededError {
    return isError(value) && value.name === 'MaxEventsExceededError';
  }
}

/**
 * Optional structured context attached to a {@link RuntimeDecryptionError},
 * carried over from the underlying decrypt call site to help diagnose the
 * failure without poking through stacks.
 */
export interface RuntimeDecryptionErrorContext {
  /** The operation that failed, useful to tell encrypt vs decrypt apart. */
  operation?: 'encrypt' | 'decrypt';
  /** Byte length of the input payload at the time of the failure. */
  byteLength?: number;
  /**
   * The first 4 bytes of the input payload, decoded as UTF-8 if printable.
   * Useful for telling apart truncated-but-valid-looking encrypted payloads
   * from completely unrelated corruption (e.g. an HTML error page surfaced
   * as a 200 OK).
   */
  formatPrefix?: string;
}

/**
 * Thrown when the SDK's built-in AES-GCM encryption layer fails to encrypt
 * or decrypt a workflow payload.
 *
 * This is an internal SDK failure: user code never invokes the SDK's
 * encryption primitives directly. Common causes:
 *
 * - A ciphertext / auth tag mismatch, typically surfaced as the native Web
 *   Crypto `OperationError: The operation failed for an operation-specific
 *   reason`. Usually caused by ciphertext mutation or truncation in transit
 *   between storage and read (truncated HTTP response, edge-cache miss
 *   returning a partial 200, proxy drop during streaming, etc.).
 * - A key resolution mismatch (wrong deployment, missing key material).
 * - A malformed encrypted envelope (too short to contain the GCM nonce
 *   and tag).
 *
 * Extends {@link WorkflowRuntimeError} so the run-failure classifier
 * routes it to `RUNTIME_ERROR`.
 */
export class RuntimeDecryptionError extends WorkflowRuntimeError {
  /** Optional structured context about the failed encrypt/decrypt call. */
  declare readonly context?: RuntimeDecryptionErrorContext;

  constructor(
    message: string,
    options?: ErrorOptions & { context?: RuntimeDecryptionErrorContext }
  ) {
    super(message, {
      cause: options?.cause,
      slug: ERROR_SLUGS.RUNTIME_DECRYPTION_FAILED,
    });
    this.name = 'RuntimeDecryptionError';
    if (options?.context !== undefined) {
      this.context = options.context;
    }
  }

  static is(value: unknown): value is RuntimeDecryptionError {
    return isError(value) && value.name === 'RuntimeDecryptionError';
  }
}

/**
 * Thrown when a stream's encryption key cannot be resolved and retrying will
 * not help: the key lookup failed with something other than a transient world
 * error (e.g. a `404`, or the run that owns the stream does not exist). The
 * original failure is the `cause`.
 *
 * Transient lookup failures (transport, timeout, or an HTTP `429` / `5xx`
 * status, whether or not the world threw a `WorkflowWorldError`) are not
 * wrapped in this error; they surface as themselves so the step retries.
 *
 * Fatal, so the step skips the retry loop.
 */
export class EncryptionKeyLookupError extends WorkflowRuntimeError {
  readonly fatal = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause });
    this.name = 'EncryptionKeyLookupError';
  }

  static is(value: unknown): value is EncryptionKeyLookupError {
    return isError(value) && value.name === 'EncryptionKeyLookupError';
  }
}

interface WorkflowBuildErrorOptions extends ErrorOptions {
  /**
   * An optional actionable hint appended to the main message, explaining how
   * the user can resolve the failure. Shown after a blank line.
   */
  hint?: string;
}

/**
 * Thrown when the workflow build pipeline (esbuild, SWC transform, file
 * discovery, bundler integration) fails in a way the user can act on.
 *
 * This is distinct from `WorkflowRuntimeError` (which is raised at runtime
 * by the workflow engine): `WorkflowBuildError` fires during `pnpm build`,
 * `next build`, or equivalent, before any workflow has started executing.
 *
 * Prefer attaching a short, actionable `hint` (e.g. `run \`pnpm install workflow\``)
 * as plain text; the rendering layer is responsible for any styling or
 * "hint:" label. Keeping `hint` plain keeps it useful in non-TTY contexts
 * (CI logs, structured error serialization) where ANSI escapes are noise.
 */
export class WorkflowBuildError extends WorkflowError {
  readonly hint?: string;

  constructor(message: string, options?: WorkflowBuildErrorOptions) {
    // Pass `hint` framed alongside the title so `WorkflowError`'s
    // constructor sees a complete `${title}\n├▶ hint: …` body before
    // it appends the `╰▶ docs: …` line. Build errors don't carry a
    // slug today, but this keeps the layout consistent if one is
    // added later.
    const body = appendFramedDetails(
      message,
      buildFramedDetails(options?.hint, undefined)
    );
    super(body, { cause: options?.cause });
    this.name = 'WorkflowBuildError';
    this.hint = options?.hint;
  }

  static is(value: unknown): value is WorkflowBuildError {
    return isError(value) && value.name === 'WorkflowBuildError';
  }
}

interface SerializationErrorOptions extends ErrorOptions {
  /**
   * An optional actionable hint appended to the main message, explaining how
   * the user can resolve the failure (e.g. "register the class with…" or
   * "move this call inside a step").
   */
  hint?: string;
}

/**
 * Thrown when a value cannot be serialized into or deserialized out of the
 * workflow event log.
 *
 * This usually indicates a user-facing mistake: passing a non-serializable
 * value (class without `WORKFLOW_SERIALIZE`, locked stream, direct workflow
 * function reference) into a step boundary, or an unregistered class
 * returning from a step.
 *
 * Internal invariants (corrupted buffers, unknown format bytes) should use
 * `WorkflowRuntimeError` instead; this class is scoped to things the user
 * can fix in their own code.
 */
export class SerializationError extends WorkflowError {
  readonly hint?: string;
  /**
   * Serialization errors are deterministic: if a step returns a non-POJO,
   * replaying the step will always produce the same non-serializable value.
   * Retrying is guaranteed to fail, so these errors are surfaced as fatal
   * and skip the step-retry loop. `FatalError.is()` recognizes any error
   * with `fatal: true` (see `packages/errors/src/index.ts`), so no other
   * wiring is required for user-thrown SerializationErrors.
   */
  readonly fatal = true;

  constructor(message: string, options?: SerializationErrorOptions) {
    // The hint carries its own docs URL (pointing at the foundations
    // serialization page, which is what users actually need to see what
    // round-trips), so we don't add a separate `╰▶ docs:` line here.
    // Avoids two URLs on the message: one already-actionable, the other
    // pointing at a generic error explainer.
    const body = appendFramedDetails(
      message,
      buildFramedDetails(options?.hint, undefined)
    );
    super(body, { cause: options?.cause });
    this.name = 'SerializationError';
    this.hint = options?.hint;
  }

  static is(value: unknown): value is SerializationError {
    return isError(value) && value.name === 'SerializationError';
  }
}

/**
 * Thrown when a step function is not registered in the current deployment.
 *
 * This is an infrastructure error, not a user code error. It typically means
 * something went wrong with the bundling/build tooling that caused the step
 * to not get built correctly.
 *
 * When this happens, the step fails (like a FatalError) and control is passed back
 * to the workflow function, which can optionally handle the failure gracefully.
 */
export class StepNotRegisteredError extends WorkflowRuntimeError {
  stepName: string;

  constructor(stepName: string) {
    super(
      `Step "${stepName}" is not registered in the current deployment. This usually indicates a build or bundling issue that caused the step to not be included in the deployment.`,
      { slug: ERROR_SLUGS.STEP_NOT_REGISTERED }
    );
    this.name = 'StepNotRegisteredError';
    this.stepName = stepName;
  }

  static is(value: unknown): value is StepNotRegisteredError {
    return isError(value) && value.name === 'StepNotRegisteredError';
  }
}

/**
 * Thrown when a workflow function is not registered in the current deployment.
 *
 * This is an infrastructure error, not a user code error. It typically means:
 * - A run was started against a deployment that does not have the workflow
 *   (e.g., the workflow was renamed or moved and a new run targeted the latest deployment)
 * - Something went wrong with the bundling/build tooling that caused the workflow
 *   to not get built correctly
 *
 * When this happens, the run fails with a `WORKFLOW_NOT_REGISTERED` error code.
 */
export class WorkflowNotRegisteredError extends WorkflowRuntimeError {
  workflowName: string;

  constructor(workflowName: string) {
    super(
      `Workflow "${workflowName}" is not registered in the current deployment. This usually means a run was started against a deployment that does not have this workflow, or there was a build/bundling issue.`,
      { slug: ERROR_SLUGS.WORKFLOW_NOT_REGISTERED }
    );
    this.name = 'WorkflowNotRegisteredError';
    this.workflowName = workflowName;
  }

  static is(value: unknown): value is WorkflowNotRegisteredError {
    return isError(value) && value.name === 'WorkflowNotRegisteredError';
  }
}

/**
 * Thrown when a workflow run is delivered to a deployment other than the one
 * it is pinned to.
 *
 * A run is pinned to one deployment when it starts, and executing anywhere
 * else is unsafe: that deployment's bundles may not match the run's history.
 */
export class WorkflowDeploymentMismatchError extends WorkflowRuntimeError {
  readonly runId: string;
  readonly expectedDeploymentId: string;
  readonly actualDeploymentId: string;
  /**
   * How many times the runtime re-routed the message before giving up. `0`
   * means recovery was never attempted: the budget is disabled, or the
   * re-route itself failed and `cause` holds the enqueue error.
   */
  readonly recoveryAttempts: number;

  constructor(
    runId: string,
    expectedDeploymentId: string,
    actualDeploymentId: string,
    options?: { recoveryAttempts?: number; cause?: unknown }
  ) {
    const recoveryAttempts = options?.recoveryAttempts ?? 0;
    // Carried in the persisted message, not just a log line: the attempt count
    // separates racing routing from a deployment that is gone.
    const recovery =
      recoveryAttempts > 0
        ? ` The runtime re-routed the message to "${expectedDeploymentId}" ${recoveryAttempts} ${pluralize('time', 'times', recoveryAttempts)} and it kept arriving elsewhere, so the run was stopped to protect against code-skew errors.`
        : ' The run was stopped to protect against code-skew errors.';
    super(
      `Workflow run "${runId}" is pinned to deployment "${expectedDeploymentId}", but was received by deployment "${actualDeploymentId}".${recovery} Verify that the run's deployment is still available and that queue callbacks are routed to it.`,
      { slug: ERROR_SLUGS.DEPLOYMENT_MISMATCH, cause: options?.cause }
    );
    this.name = 'WorkflowDeploymentMismatchError';
    this.runId = runId;
    this.expectedDeploymentId = expectedDeploymentId;
    this.actualDeploymentId = actualDeploymentId;
    this.recoveryAttempts = recoveryAttempts;
  }

  static is(value: unknown): value is WorkflowDeploymentMismatchError {
    return isError(value) && value.name === 'WorkflowDeploymentMismatchError';
  }
}

/**
 * Thrown when performing operations on a workflow run that does not exist.
 *
 * This error occurs when you call methods on a run object (e.g. `run.status`,
 * `run.cancel()`, `run.returnValue`) but the underlying run ID does not match
 * any known workflow run. Note that `getRun(id)` itself is synchronous and will
 * not throw; this error is raised when subsequent operations discover the run
 * is missing.
 *
 * Use the static `WorkflowRunNotFoundError.is()` method for type-safe checking
 * in catch blocks.
 *
 * @example
 * ```ts
 * import { WorkflowRunNotFoundError } from "workflow/internal/errors";
 *
 * try {
 *   const status = await run.status;
 * } catch (error) {
 *   if (WorkflowRunNotFoundError.is(error)) {
 *     console.error(`Run ${error.runId} does not exist`);
 *   }
 * }
 * ```
 */
export class WorkflowRunNotFoundError extends WorkflowError {
  runId: string;

  constructor(runId: string) {
    super(`Workflow run "${runId}" not found`, {});
    this.name = 'WorkflowRunNotFoundError';
    this.runId = runId;
  }

  static is(value: unknown): value is WorkflowRunNotFoundError {
    return isError(value) && value.name === 'WorkflowRunNotFoundError';
  }
}

/**
 * Thrown when a hook token is already in use by another active workflow run.
 *
 * This is a user error: it means the same custom token was passed to
 * `createHook` in two or more concurrent runs. Use a unique token per run
 * (or omit the token to let the runtime generate one automatically).
 *
 * `start(workflow, args, { hook })` throws it with `kind: 'start'` for a
 * duplicate start: no run was created, and `conflictingRunId` owns the token.
 */
export class HookConflictError extends WorkflowError {
  token: string;
  // TODO: Make this required once all persisted hook_conflict events and World
  // implementations always include the active hook owner's run ID.
  conflictingRunId?: string;
  /** `'start'` when a `start({ hook })` was refused; no run was created. */
  kind?: 'start';

  constructor(
    token: string,
    conflictingRunId?: string,
    options?: { kind?: 'start' }
  ) {
    super(
      options?.kind === 'start'
        ? // Without the token: this message becomes the start span's status.
          `No run was created: workflow run "${conflictingRunId}" already owns this hook token`
        : `Hook token "${token}" is already in use by another workflow${conflictingRunId ? ` (run "${conflictingRunId}")` : ''}`,
      {
        slug: ERROR_SLUGS.HOOK_CONFLICT,
      }
    );
    this.name = 'HookConflictError';
    this.token = token;
    if (conflictingRunId !== undefined) {
      this.conflictingRunId = conflictingRunId;
    }
    if (options?.kind !== undefined) this.kind = options.kind;
  }

  static is(value: unknown): value is HookConflictError {
    return isError(value) && value.name === 'HookConflictError';
  }
}

/**
 * Thrown from `await hook` (or the hook's async iterator) when another run
 * took this hook's token with `createHook({ token, experimental_force: true })`.
 *
 * The hook is disposed: payloads it received before the takeover were still
 * delivered, everything after goes to the new owner, and this run's log holds
 * a `hook_disposed` naming the run that took it. Whether that ends the run is
 * the workflow's call — catch it to hand over gracefully, or let it fail.
 *
 * Use the static `HookForceClaimedError.is()` method for type-safe checking
 * in catch blocks; the class identity differs between the workflow VM and the
 * host, so `instanceof` is not reliable across that boundary.
 */
export class HookForceClaimedError extends WorkflowError {
  token: string;
  /** The run that took the token. */
  claimedByRunId: string;
  /** The hook (in `claimedByRunId`) the token now belongs to. */
  claimedByHookId?: string;

  constructor(token: string, claimedByRunId: string, claimedByHookId?: string) {
    super(
      `Hook token "${token}" was force-claimed by another workflow (run "${claimedByRunId}")`,
      { slug: ERROR_SLUGS.HOOK_FORCE_CLAIMED }
    );
    this.name = 'HookForceClaimedError';
    this.token = token;
    this.claimedByRunId = claimedByRunId;
    if (claimedByHookId !== undefined) {
      this.claimedByHookId = claimedByHookId;
    }
  }

  static is(value: unknown): value is HookForceClaimedError {
    return isError(value) && value.name === 'HookForceClaimedError';
  }
}

/**
 * Thrown by `experimental_rateLimit()` in a workflow when the call's earliest
 * slot on its key is past its `maxWait`. Nothing was reserved, so the call
 * used up none of the key's capacity.
 *
 * Use the static `RateLimitMaxWaitError.is()` method for type-safe checking
 * in catch blocks; the class identity differs between the workflow VM and the
 * host, so `instanceof` is not reliable across that boundary.
 */
export class RateLimitMaxWaitError extends WorkflowError {
  key: string;
  /** When the call would have gone ahead, had it waited. */
  wouldAcquireAt?: Date;

  constructor(key: string, wouldAcquireAt?: Date) {
    super(
      `Rate limit "${key}" has no slot within the call's maxWait` +
        (wouldAcquireAt
          ? ` (next slot at ${wouldAcquireAt.toISOString()})`
          : ''),
      { slug: ERROR_SLUGS.RATE_LIMIT_MAX_WAIT }
    );
    this.name = 'RateLimitMaxWaitError';
    this.key = key;
    if (wouldAcquireAt !== undefined) this.wouldAcquireAt = wouldAcquireAt;
  }

  static is(value: unknown): value is RateLimitMaxWaitError {
    return isError(value) && value.name === 'RateLimitMaxWaitError';
  }
}

/**
 * Thrown by `experimental_lock()` when the key already has as many calls
 * waiting as it admits (100,000 per key): the call took no place in the queue.
 */
export class LockWaitlistFullError extends WorkflowError {
  key: string;

  constructor(key: string) {
    super(
      `Lock ${JSON.stringify(key)} has too many calls waiting for it already`,
      {
        slug: ERROR_SLUGS.LOCK_WAITLIST_FULL,
      }
    );
    this.name = 'LockWaitlistFullError';
    this.key = key;
  }

  static is(value: unknown): value is LockWaitlistFullError {
    return isError(value) && value.name === 'LockWaitlistFullError';
  }
}

/**
 * Thrown into workflow code when a run held a slot of `experimental_lock()`
 * and the slot's lease ran out while it was still held. The World frees an
 * expired slot and may hand it to the next waiter at once, so the run no
 * longer has the lock. A step that was already running when the lease ran
 * out may finish, but nothing more runs under the slot: a new step, a step's
 * retry, a sleep, a hook or webhook, or another lock call throws this
 * instead. Releasing the slot still works.
 *
 * Catch it to reconcile: release the slot, and check the external resource
 * the lock guarded, using `fencingToken` to tell this holder's writes from a
 * later holder's.
 */
export class LockLostError extends WorkflowError {
  key: string;
  /** The fencing token of the slot whose lease ran out. */
  fencingToken: number;
  /** When the slot's lease ran out. */
  leaseExpiresAt: Date;
  /** Why the slot was lost: always `lease_expired`. */
  reason: 'lease_expired';

  constructor(key: string, fencingToken: number, leaseExpiresAt: Date) {
    const ms = +leaseExpiresAt;
    super(
      `Lock ${JSON.stringify(key)}: its lease expired at ${Number.isNaN(ms) ? 'an unknown time' : new Date(ms).toISOString()} while held. A step that was already running could finish, but nothing more can run under it`,
      {
        slug: ERROR_SLUGS.LOCK_LOST,
      }
    );
    this.name = 'LockLostError';
    this.key = key;
    this.fencingToken = fencingToken;
    // Kept as given, so a Date of the workflow's own realm stays one.
    this.leaseExpiresAt = leaseExpiresAt;
    this.reason = 'lease_expired';
  }

  static is(value: unknown): value is LockLostError {
    return isError(value) && value.name === 'LockLostError';
  }
}

/**
 * Thrown by `experimental_lock()` when the call asked for more concurrency
 * than the World accepts: the World refused it, and the call took no place
 * in the queue. The SDK sets no maximum of its own; each World may.
 */
export class LockConcurrencyTooHighError extends WorkflowError {
  key: string;
  /** The concurrency the call asked for. */
  concurrency: number;
  /** The maximum concurrency the World accepts, when it said. */
  maxConcurrency?: number;

  constructor(key: string, concurrency: number, maxConcurrency?: number) {
    super(
      maxConcurrency === undefined
        ? `Lock ${JSON.stringify(key)} asked for concurrency ${concurrency}, which is more than this World accepts`
        : `Lock ${JSON.stringify(key)} asked for concurrency ${concurrency}, but this World accepts at most ${maxConcurrency}`,
      { slug: ERROR_SLUGS.LOCK_CONCURRENCY_TOO_HIGH }
    );
    this.name = 'LockConcurrencyTooHighError';
    this.key = key;
    this.concurrency = concurrency;
    if (maxConcurrency !== undefined) this.maxConcurrency = maxConcurrency;
  }

  static is(value: unknown): value is LockConcurrencyTooHighError {
    return isError(value) && value.name === 'LockConcurrencyTooHighError';
  }
}

/**
 * Thrown by `experimental_lock()` when the call ended without ever holding a
 * slot, for any reason but a full waitlist (`LockWaitlistFullError`) or too
 * high a concurrency (`LockConcurrencyTooHighError`). A call with
 * `{ wait: false }` that found no free slot (`held`) rejects with its
 * subclass, `LockWaitError`. Otherwise the World refused it,
 * or its place ended before it held (`expired`: the slot handed to it was not
 * claimed in time; `reclaimed`, `released`, `withdrawn`), or for a reason
 * this version of the SDK does not know. The call took no slot, so nothing
 * ran under it and it is safe to call again. `reason` is the World's own.
 */
export class LockFailedError extends WorkflowError {
  key: string;
  /** The reason the World gave. */
  reason: string;

  /**
   * @param details - @internal For a subclass: its own message and docs slug.
   */
  constructor(
    key: string,
    reason: string,
    details?: { message: string; slug: ErrorSlug }
  ) {
    super(
      details?.message ??
        `Lock ${JSON.stringify(key)} failed before it was held (${reason})`,
      { slug: details?.slug ?? ERROR_SLUGS.LOCK_FAILED }
    );
    this.name = 'LockFailedError';
    this.key = key;
    this.reason = reason;
  }

  /** Also true for its subclass, {@link LockWaitError}. */
  static is(value: unknown): value is LockFailedError {
    return (
      isError(value) &&
      (value.name === 'LockFailedError' || value.name === 'LockWaitError')
    );
  }
}

/**
 * Thrown by `experimental_lock()` called with `{ wait: false }` when the key
 * had no free slot at that moment (or other calls were already waiting for
 * one): the call asked not to wait, so it took no slot and no place in the
 * queue. Nothing ran under it, and it is safe to call again later. A
 * `LockFailedError` whose `reason` is `held`.
 */
export class LockWaitError extends LockFailedError {
  declare reason: 'held';

  constructor(key: string) {
    super(key, 'held', {
      message: `Lock ${JSON.stringify(key)} had no free slot, and the call asked not to wait for one ({ wait: false })`,
      slug: ERROR_SLUGS.LOCK_WAIT,
    });
    this.name = 'LockWaitError';
  }

  static is(value: unknown): value is LockWaitError {
    return isError(value) && value.name === 'LockWaitError';
  }
}

/**
 * `WorkflowWorldError.code`s a World refuses a lock write with that never
 * committed anything. None is a conflict: a client reading one as "already
 * created" would take the write as committed.
 */
export const LOCK_REFUSAL_CODES = {
  /** The call was already asked for with another key, concurrency or lease. */
  REQUEST_MISMATCH: 'lock-request-mismatch',
  /** A `lock_acquired` names a slot that holds no `lock_created` of the call. */
  ACQUIRED_WITHOUT_CREATED: 'lock-acquired-without-lock-created',
  /** A `lock_released` under a token the call never held. */
  NOT_HELD: 'lock-not-held',
  /** A lock write for a call the run never created. */
  CALL_UNKNOWN: 'lock-call-unknown',
} as const;

/**
 * Thrown when calling `resumeHook()` or `resumeWebhook()` with a token that
 * does not match any active hook.
 *
 * Common causes:
 * - The hook has expired (past its TTL)
 * - The hook was already disposed after being consumed
 * - The workflow has not started yet, so the hook does not exist
 *
 * A common pattern is to catch this error and start a new workflow run when
 * the hook does not exist yet (the "resume or start" pattern).
 *
 * Use the static `HookNotFoundError.is()` method for type-safe checking in
 * catch blocks.
 *
 * @example
 * ```ts
 * import { HookNotFoundError } from "workflow/internal/errors";
 *
 * try {
 *   await resumeHook(token, payload);
 * } catch (error) {
 *   if (HookNotFoundError.is(error)) {
 *     // Hook doesn't exist, so start a new workflow run instead
 *     await startWorkflow("myWorkflow", payload);
 *   }
 * }
 * ```
 */
export class HookNotFoundError extends WorkflowError {
  token: string;

  constructor(token: string) {
    super('Hook not found', {});
    this.name = 'HookNotFoundError';
    this.token = token;
  }

  static is(value: unknown): value is HookNotFoundError {
    return isError(value) && value.name === 'HookNotFoundError';
  }
}

/**
 * Thrown when an operation conflicts with the current state of an entity.
 * This includes attempts to modify an entity already in a terminal state,
 * create an entity that already exists, or any other 409-style conflict.
 *
 * The workflow runtime handles this error automatically. Users interacting
 * with world storage backends directly may encounter it.
 *
 * `code` carries the World's reason for the conflict when it gives one, such
 * as {@link RUN_ALREADY_STARTED_CODE}. Without a code, the conflict says
 * nothing about which of those cases it is.
 */
export class EntityConflictError extends WorkflowWorldError {
  constructor(message: string, options?: { code?: string; url?: string }) {
    super(message, options);
    this.name = 'EntityConflictError';
  }

  static is(value: unknown): value is EntityConflictError {
    return isError(value) && value.name === 'EntityConflictError';
  }
}

/**
 * Error code a World gives an {@link EntityConflictError} refusing a second
 * `run_started` for a run that is running: the run was started, by this
 * delivery's own earlier attempt or by another one, and has not finished. It
 * does not mean the run finished, which a World answers differently.
 */
export const RUN_ALREADY_STARTED_CODE = 'run-already-started';

/** Whether `error` refuses a `run_started` because the run already started. */
export function isRunAlreadyStartedError(
  error: unknown
): error is EntityConflictError {
  return (
    EntityConflictError.is(error) && error.code === RUN_ALREADY_STARTED_CODE
  );
}

/**
 * Thrown when a run is no longer available, either because it has been
 * cleaned up, expired, or already reached a terminal state (completed/failed).
 *
 * Also thrown by `await run.returnValue` when the run's data passed its
 * retention boundary — because it was started with
 * `experimental_retention: 0`, or simply because it aged out of the World's
 * default window. The run's metadata usually outlives its payloads, so
 * `runStatus` and `expiredAt` are populated when the World still has them: the
 * caller can tell "it succeeded, but the result is gone" from "it failed".
 * When even the metadata is gone the World reports the run as missing and you
 * get {@link WorkflowRunNotFoundError} instead.
 *
 * This is terminal. Retrying cannot bring the data back.
 */
export class RunExpiredError extends WorkflowWorldError {
  constructor(
    message: string,
    /** The run whose data expired, when the caller knew it. */
    readonly runId?: string,
    /**
     * The run's terminal status, when its metadata outlived its payloads.
     * Lets a caller distinguish a successful run whose result is gone from a
     * failed one whose error is gone.
     *
     * Named `runStatus` rather than `status` because the base
     * {@link WorkflowWorldError} already carries the HTTP `status`.
     */
    readonly runStatus?: string,
    /** When the data passed its retention boundary, if the World reports it. */
    readonly expiredAt?: Date
  ) {
    super(message, { status: 410, code: 'run-expired' });
    this.name = 'RunExpiredError';
  }

  static is(value: unknown): value is RunExpiredError {
    return isError(value) && value.name === 'RunExpiredError';
  }
}

/**
 * Thrown when Workflow's stream infrastructure fails to read or write data.
 * The failure is attributable to the Workflow service rather than user code.
 */
export class StreamError extends WorkflowWorldError {
  constructor(
    message: string,
    options?: { cause?: unknown; url?: string; status?: number }
  ) {
    super(message, {
      code: RUN_ERROR_CODES.STREAM_ERROR,
      cause: options?.cause,
      url: options?.url,
      status: options?.status,
    });
    this.name = 'StreamError';
  }

  static is(value: unknown): value is StreamError {
    return (
      isError(value) &&
      (value.name === 'StreamError' ||
        value.name === 'StreamWriteOutcomeUnknownError')
    );
  }
}

/**
 * Thrown when a stream write's connection failed before the backend replied,
 * so whether its chunks were stored is unknown. The writer cannot continue:
 * a later write could land ahead of the unknown one, or duplicate it.
 *
 * Worlds that can deduplicate a resend recover from this themselves; this
 * error means they could not (the backend does not support it, or the
 * resends failed too). Callers that need the stream complete can restart it, retry
 * the step, or fall back to another transport. A `StreamError`, so
 * `StreamError.is()` matches it.
 */
export class StreamWriteOutcomeUnknownError extends StreamError {
  constructor(
    message: string,
    options?: { cause?: unknown; url?: string; status?: number }
  ) {
    super(message, options);
    this.name = 'StreamWriteOutcomeUnknownError';
  }

  static is(value: unknown): value is StreamWriteOutcomeUnknownError {
    return isError(value) && value.name === 'StreamWriteOutcomeUnknownError';
  }
}

/**
 * Thrown when a stream is no longer readable because its owning run passed its
 * storage-retention boundary. This is terminal: retrying cannot restore data.
 *
 * Unlike {@link RunExpiredError}, this identifies the failed stream read and
 * exposes the server's authoritative expiry timestamp for user-facing errors.
 */
export class StreamExpiredError extends WorkflowWorldError {
  constructor(
    message: string,
    readonly runId?: string,
    readonly streamId?: string,
    readonly expiredAt?: Date
  ) {
    super(message, { status: 410, code: 'stream-expired' });
    this.name = 'StreamExpiredError';
  }

  static is(value: unknown): value is StreamExpiredError {
    return isError(value) && value.name === 'StreamExpiredError';
  }
}

/**
 * Thrown when an operation cannot proceed because a required timestamp
 * (e.g. retryAfter) has not been reached yet.
 *
 * The workflow runtime handles this error automatically. Users interacting
 * with world storage backends directly may encounter it.
 *
 * @property retryAfter - Delay in seconds before the operation can be retried.
 */
export class TooEarlyError extends WorkflowWorldError {
  /**
   * A lock call still waiting for its slot: when to ask again, to the
   * millisecond (`retryAfter` is in whole seconds).
   */
  retryAt?: Date;
  /**
   * Waiting lock calls the refused write still handed a slot to (its
   * housekeeping may free one): the runtime wakes their runs.
   */
  lockHandoffs?: Array<{
    runId: string;
    correlationId: string;
    fencingToken: number;
    deploymentId?: string;
    workflowName?: string;
  }>;
  /**
   * A lock call still waiting, on a World that runs lock ticks: the tick
   * that serves its queue (`id`, and `at` in epoch ms), which the runtime
   * arms. Without a `retryAt` beside it the call has no timer of its own:
   * the tick and handoff wakes wake it.
   */
  lockTick?: { id: string; at: number };

  constructor(
    message: string,
    options?: {
      retryAfter?: number;
      retryAt?: Date;
      lockHandoffs?: TooEarlyError['lockHandoffs'];
      lockTick?: TooEarlyError['lockTick'];
    }
  ) {
    super(message, { retryAfter: options?.retryAfter });
    this.name = 'TooEarlyError';
    if (options?.retryAt !== undefined) this.retryAt = options.retryAt;
    if (options?.lockTick !== undefined) this.lockTick = options.lockTick;
    if (
      options?.lockHandoffs !== undefined &&
      options.lockHandoffs.length > 0
    ) {
      this.lockHandoffs = options.lockHandoffs;
    }
  }

  static is(value: unknown): value is TooEarlyError {
    return isError(value) && value.name === 'TooEarlyError';
  }
}

/**
 * Thrown when a request is rate limited by the workflow backend.
 *
 * The workflow runtime handles this error automatically with retry logic.
 * Users interacting with world storage backends directly may encounter it
 * if retries are exhausted.
 *
 * @property retryAfter - Delay in seconds before the request can be retried.
 */
export class ThrottleError extends WorkflowWorldError {
  retryAfter?: number;

  constructor(message: string, options?: { retryAfter?: number }) {
    super(message);
    this.name = 'ThrottleError';
    this.retryAfter = options?.retryAfter;
  }

  static is(value: unknown): value is ThrottleError {
    return isError(value) && value.name === 'ThrottleError';
  }
}

/**
 * Thrown when the backend rejects an event creation because the client's
 * event-log snapshot is stale: the log the client replayed from is missing
 * an event the backend has already recorded (HTTP 412).
 *
 * The workflow runtime handles this automatically: it restarts the replay from
 * a corrected event log, ultimately re-enqueueing the run if it cannot catch
 * up. Users interacting with world storage backends directly may encounter it.
 *
 * @property retryAfter - Delay in seconds before retrying. Accepted for
 *   forward-compatibility; the runtime restarts its replay immediately and
 *   does not read this field.
 * @property details - Optional rejection detail supplied by the World. A World
 *   MAY attach the events the client's snapshot was missing so the client can
 *   correct its log without a follow-up fetch. The attached set must account
 *   for the whole discrepancy the rejection reported or be omitted entirely; a
 *   client that receives nothing does the authoritative full reload, which is
 *   always correct. Typed `unknown` because this package cannot depend
 *   on the event type; consumers narrow it themselves and must treat a
 *   missing or malformed value as "no detail" (a full reload is always
 *   correct).
 */
export class PreconditionFailedError extends WorkflowWorldError {
  readonly details?: unknown;

  constructor(
    message: string,
    options?: { retryAfter?: number; details?: unknown }
  ) {
    super(message, { status: 412, retryAfter: options?.retryAfter });
    this.name = 'PreconditionFailedError';
    this.details = options?.details;
  }

  static is(value: unknown): value is PreconditionFailedError {
    return isError(value) && value.name === 'PreconditionFailedError';
  }
}

/** Error code a World uses for an {@link InBandSupersededError} refusal. */
export const IN_BAND_SUPERSEDED_CODE = 'in-band-superseded';

/**
 * Thrown when a World refuses an in-band write (a write made by the run's
 * orchestrator) because another orchestrator invocation of the same run has
 * written in-band since this one loaded the log (HTTP 412,
 * `in-band-superseded`).
 *
 * The in-band fence is what keeps a run to one orchestrator writer. An
 * invocation that receives this error has been superseded: it stops writing
 * and stops running step bodies, sends the queue messages its own committed
 * writes still owe (background step messages, wait timers), and asks for a
 * redelivery of its queue message instead of acknowledging it: the
 * redelivery re-sends what a second delivery of the same message may have
 * committed and never sent, and continues the run if no other invocation
 * does. The runtime handles all of this;
 * users calling a World's storage API directly may encounter it.
 *
 * @property seq - The run's allocated position count at the time of the
 *   refusal, when the World reports it. Diagnostic only.
 * @property seqInBand - The run's in-band position count at the time of the
 *   refusal, when the World reports it. Diagnostic only: a client must never
 *   adopt it as its own count, since that would make it a writer without
 *   having seen the events the count stands for.
 */
export class InBandSupersededError extends WorkflowWorldError {
  readonly seq?: number;
  readonly seqInBand?: number;

  constructor(message: string, options?: { seq?: number; seqInBand?: number }) {
    super(message, { status: 412, code: IN_BAND_SUPERSEDED_CODE });
    this.name = 'InBandSupersededError';
    this.seq = options?.seq;
    this.seqInBand = options?.seqInBand;
  }

  static is(value: unknown): value is InBandSupersededError {
    return isError(value) && value.name === 'InBandSupersededError';
  }
}

/**
 * Thrown when awaiting `run.returnValue` on a workflow run that was cancelled.
 *
 * This error indicates that the workflow was explicitly cancelled (via
 * `run.cancel()`) and will not produce a return value. You can check for
 * cancellation before awaiting the return value by inspecting `run.status`.
 *
 * Use the static `WorkflowRunCancelledError.is()` method for type-safe
 * checking in catch blocks.
 *
 * @example
 * ```ts
 * import { WorkflowRunCancelledError } from "workflow/internal/errors";
 *
 * try {
 *   const result = await run.returnValue;
 * } catch (error) {
 *   if (WorkflowRunCancelledError.is(error)) {
 *     console.log(`Run ${error.runId} was cancelled`);
 *   }
 * }
 * ```
 */
export class WorkflowRunCancelledError extends WorkflowError {
  /** Terminal and immutable, for the same reason as {@link WorkflowRunFailedError.fatal}. */
  fatal = true;
  runId: string;

  constructor(runId: string) {
    super(`Workflow run "${runId}" cancelled`, {});
    this.name = 'WorkflowRunCancelledError';
    this.runId = runId;
  }

  static is(value: unknown): value is WorkflowRunCancelledError {
    return isError(value) && value.name === 'WorkflowRunCancelledError';
  }
}

/**
 * Thrown when attempting to operate on a workflow run that requires a newer World version.
 *
 * This error occurs when a run was created with a newer spec version than the
 * current World implementation supports. To resolve this, upgrade your
 * `workflow` packages to a version that supports the required spec version.
 *
 * Use the static `RunNotSupportedError.is()` method for type-safe checking in
 * catch blocks.
 *
 * @example
 * ```ts
 * import { RunNotSupportedError } from "workflow/internal/errors";
 *
 * try {
 *   const status = await run.status;
 * } catch (error) {
 *   if (RunNotSupportedError.is(error)) {
 *     console.error(
 *       `Run requires spec v${error.runSpecVersion}, ` +
 *       `but world supports v${error.worldSpecVersion}`
 *     );
 *   }
 * }
 * ```
 */
export class RunNotSupportedError extends WorkflowError {
  readonly runSpecVersion: number;
  readonly worldSpecVersion: number;

  constructor(runSpecVersion: number, worldSpecVersion: number) {
    super(
      `Run requires spec version ${runSpecVersion}, but world supports version ${worldSpecVersion}. ` +
        `Please upgrade 'workflow' package.`
    );
    this.name = 'RunNotSupportedError';
    this.runSpecVersion = runSpecVersion;
    this.worldSpecVersion = worldSpecVersion;
  }

  static is(value: unknown): value is RunNotSupportedError {
    return isError(value) && value.name === 'RunNotSupportedError';
  }
}

/**
 * A fatal error is an error that cannot be retried.
 * It will cause the step to fail and the error will
 * be bubbled up to the workflow logic.
 *
 * Any error can opt into the non-retry behavior by setting a `fatal: true`
 * own property. This is how structured error classes that aren't direct
 * `FatalError` subclasses (e.g. context-violation errors) signal to the
 * step executor that retrying will never help (the user's code is calling
 * a workflow-only API from the wrong context, or similar) and burning
 * retry attempts produces a wall of duplicated log output.
 */
export class FatalError extends Error {
  fatal = true;

  constructor(message: string) {
    super(message);
    this.name = 'FatalError';
  }

  static is(value: unknown): value is FatalError {
    if (!isError(value)) return false;
    if (value.name === 'FatalError') return true;
    return (value as { fatal?: unknown }).fatal === true;
  }
}

export interface RetryableErrorOptions {
  /**
   * The number of milliseconds to wait before retrying the step.
   * Can also be a duration string (e.g., "5s", "2m") or a Date object.
   * If not provided, the step will be retried after 1 second (1000 milliseconds).
   */
  retryAfter?: number | StringValue | Date;
}

/**
 * An error that can happen during a step execution, allowing
 * for configuration of the retry behavior.
 */
export class RetryableError extends Error {
  /**
   * The Date when the step should be retried.
   */
  retryAfter: Date;

  constructor(message: string, options: RetryableErrorOptions = {}) {
    super(message);
    this.name = 'RetryableError';

    if (options.retryAfter !== undefined) {
      this.retryAfter = parseDurationToDate(options.retryAfter);
    } else {
      // Default to 1 second (1000 milliseconds)
      this.retryAfter = new Date(Date.now() + 1000);
    }
  }

  static is(value: unknown): value is RetryableError {
    return isError(value) && value.name === 'RetryableError';
  }
}

export const VERCEL_403_ERROR_MESSAGE =
  'Your current vercel account does not have access to this resource. Use `vercel login` or `vercel switch` to ensure you are linked to the right account.';

export { RUN_ERROR_CODES, type RunErrorCode } from './error-codes.js';

// ---------------------------------------------------------------------------
// Cross-realm class registration
// ---------------------------------------------------------------------------
//
// `FatalError`, `RetryableError`, and `HookConflictError` are not built-ins, so different realms
// (e.g. the workflow VM context vs. the host context that runs the queue
// handler) bundle and load their own copies of this module, meaning each
// realm has its own distinct class identity. Cross-realm `instanceof` fails
// because the prototype chains never meet.
//
// To let serialization revivers reconstruct a value as the *consumer's*
// FatalError (so user-code `err instanceof FatalError` passes), each bundled
// copy of this module self-registers its class on `globalThis` via a known
// Symbol.for key. Revivers in `@workflow/core` look up the class via the
// consumer's globalThis at hydration time.
//
// First registration in a given realm wins. The descriptor is non-writable
// and non-configurable to make accidental clobbering loud.
const FATAL_ERROR_KEY = Symbol.for('@workflow/errors//FatalError');
const RETRYABLE_ERROR_KEY = Symbol.for('@workflow/errors//RetryableError');
const HOOK_CONFLICT_ERROR_KEY = Symbol.for(
  '@workflow/errors//HookConflictError'
);
const HOOK_FORCE_CLAIMED_ERROR_KEY = Symbol.for(
  '@workflow/errors//HookForceClaimedError'
);
const RATE_LIMIT_MAX_WAIT_ERROR_KEY = Symbol.for(
  '@workflow/errors//RateLimitMaxWaitError'
);
const LOCK_WAITLIST_FULL_ERROR_KEY = Symbol.for(
  '@workflow/errors//LockWaitlistFullError'
);
const LOCK_LOST_ERROR_KEY = Symbol.for('@workflow/errors//LockLostError');
const LOCK_CONCURRENCY_TOO_HIGH_ERROR_KEY = Symbol.for(
  '@workflow/errors//LockConcurrencyTooHighError'
);
const LOCK_FAILED_ERROR_KEY = Symbol.for('@workflow/errors//LockFailedError');
const LOCK_WAIT_ERROR_KEY = Symbol.for('@workflow/errors//LockWaitError');
const RUNTIME_DECRYPTION_ERROR_KEY = Symbol.for(
  '@workflow/errors//RuntimeDecryptionError'
);
const STREAM_ERROR_KEY = Symbol.for('@workflow/errors//StreamError');
const WORKFLOW_START_ERROR_KEY = Symbol.for(
  '@workflow/errors//WorkflowStartError'
);

if (typeof globalThis !== 'undefined') {
  if (!Object.hasOwn(globalThis, FATAL_ERROR_KEY)) {
    Object.defineProperty(globalThis, FATAL_ERROR_KEY, {
      value: FatalError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, RETRYABLE_ERROR_KEY)) {
    Object.defineProperty(globalThis, RETRYABLE_ERROR_KEY, {
      value: RetryableError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, HOOK_CONFLICT_ERROR_KEY)) {
    Object.defineProperty(globalThis, HOOK_CONFLICT_ERROR_KEY, {
      value: HookConflictError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, HOOK_FORCE_CLAIMED_ERROR_KEY)) {
    Object.defineProperty(globalThis, HOOK_FORCE_CLAIMED_ERROR_KEY, {
      value: HookForceClaimedError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, LOCK_WAITLIST_FULL_ERROR_KEY)) {
    Object.defineProperty(globalThis, LOCK_WAITLIST_FULL_ERROR_KEY, {
      value: LockWaitlistFullError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, LOCK_LOST_ERROR_KEY)) {
    Object.defineProperty(globalThis, LOCK_LOST_ERROR_KEY, {
      value: LockLostError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, LOCK_CONCURRENCY_TOO_HIGH_ERROR_KEY)) {
    Object.defineProperty(globalThis, LOCK_CONCURRENCY_TOO_HIGH_ERROR_KEY, {
      value: LockConcurrencyTooHighError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, LOCK_FAILED_ERROR_KEY)) {
    Object.defineProperty(globalThis, LOCK_FAILED_ERROR_KEY, {
      value: LockFailedError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, LOCK_WAIT_ERROR_KEY)) {
    Object.defineProperty(globalThis, LOCK_WAIT_ERROR_KEY, {
      value: LockWaitError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, RATE_LIMIT_MAX_WAIT_ERROR_KEY)) {
    Object.defineProperty(globalThis, RATE_LIMIT_MAX_WAIT_ERROR_KEY, {
      value: RateLimitMaxWaitError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, RUNTIME_DECRYPTION_ERROR_KEY)) {
    Object.defineProperty(globalThis, RUNTIME_DECRYPTION_ERROR_KEY, {
      value: RuntimeDecryptionError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, STREAM_ERROR_KEY)) {
    Object.defineProperty(globalThis, STREAM_ERROR_KEY, {
      value: StreamError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  if (!Object.hasOwn(globalThis, WORKFLOW_START_ERROR_KEY)) {
    Object.defineProperty(globalThis, WORKFLOW_START_ERROR_KEY, {
      value: WorkflowStartError,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
}
