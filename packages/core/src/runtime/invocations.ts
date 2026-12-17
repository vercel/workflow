import {
  HookNotFoundError,
  RunExpiredError,
  WorkflowRunNotFoundError,
  WorkflowRuntimeError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  HealthCheckPayloadSchema,
  isTerminalWorkflowRunStatus,
  type Queue,
  readRunRetention,
  WorkflowInvokePayloadSchema,
  type World,
} from '@workflow/world';
import { z } from 'zod';
import * as Attribute from '../telemetry/semantic-conventions.js';
import { trace } from '../telemetry.js';
import {
  JOINED_EXECUTION,
  liveDelivery,
  pauseDeliveryWatchdog,
  untilDeliveryAbandoned,
} from './delivery-watchdog.js';
import { specVersionForRunWrite } from './run-spec-version.js';

/** Runner protocol, not a hook-specific World operation. */
export const HookInvocationSchema = z.object({
  type: z.literal('hook_resume'),
  version: z.literal(1),
  hookId: z.string(),
  token: z.string(),
  payload: z.instanceof(Uint8Array),
});

export const HookInvocationResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted') }),
  z.object({
    status: z.literal('rejected'),
    code: z.enum(['HOOK_NOT_FOUND', 'INVALID_INPUT']),
  }),
]);
type HookInvocationResult = z.infer<typeof HookInvocationResultSchema>;

/** Validate a hook input and persist its event. World delivers the returned result. */
export async function handleInvocation(
  world: World,
  runId: string,
  requestId: string,
  payload: unknown
): Promise<HookInvocationResult> {
  const parsed = HookInvocationSchema.safeParse(payload);
  if (!parsed.success || !requestId)
    throw new WorkflowWorldError('Invalid invocation input', {
      status: 400,
      code: 'INVALID_INPUT',
    });
  const input = parsed.data;
  const digest = Buffer.from(
    await crypto.subtle.digest('SHA-256', input.payload)
  ).toString('hex');
  // The run's spec version, which the `hook_received` is stamped with.
  let runSpecVersion: number | undefined;
  try {
    const hook = await world.hooks.get(input.hookId);
    if (hook.runId !== runId || hook.token !== input.token)
      throw new HookNotFoundError(input.token);
    const run = await world.runs.get(runId, { resolveData: 'none' });
    runSpecVersion = run.specVersion;
    if (isTerminalWorkflowRunStatus(run.status))
      throw new HookNotFoundError(input.token);
  } catch (error) {
    if (!isHookGone(error)) throw error;
    const run = await world.runs.get(runId, { resolveData: 'none' });
    runSpecVersion = run.specVersion;
    if (
      run.expiredAt ||
      (isTerminalWorkflowRunStatus(run.status) &&
        readRunRetention(run.attributes).mode === 'none')
    ) {
      throw new WorkflowWorldError(
        'Invocation data has expired under the run retention policy',
        { status: 410, code: 'INVOCATION_DATA_EXPIRED' }
      );
    }
    // Only the uncommon disposed/terminal retry needs this read. A prior
    // durable identity lets events.create validate/converge before lifecycle
    // rejection; a new input still cannot resurrect a disposed hook.
    if (
      !world.capabilities?.hookResumeDedup ||
      !(await hasResume(world, runId, input.hookId, requestId))
    ) {
      throw error;
    }
  }
  await liveDelivery(world).events.create(
    runId,
    {
      eventType: 'hook_received',
      correlationId: input.hookId,
      specVersion: specVersionForRunWrite(runSpecVersion),
      eventData: { token: input.token, payload: input.payload },
    },
    {
      inBand: false,
      ...(world.capabilities?.hookResumeDedup
        ? { resumeId: requestId, resumePayloadDigest: digest }
        : {}),
    }
  );
  return { status: 'accepted' };
}

function isHookGone(error: unknown) {
  return (
    HookNotFoundError.is(error) ||
    RunExpiredError.is(error) ||
    WorkflowRunNotFoundError.is(error)
  );
}

async function hasResume(
  world: World,
  runId: string,
  hookId: string,
  requestId: string
) {
  let cursor: string | null = null;
  do {
    const page = await world.events.listByCorrelationId({
      runId,
      correlationId: hookId,
      resolveData: 'none',
      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    if (
      page.data.some(
        (event) =>
          event.eventType === 'hook_received' && event.resumeId === requestId
      )
    )
      return true;
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return false;
}

/** Track processed inputs and notify workflow execution when a run has new activity. */
export class RunInputActivity {
  revision = 0;
  private listeners = new Set<() => void>();
  notify() {
    this.revision++;
    for (const notify of this.listeners) notify();
  }
  async waitForActivity(since: number, timeoutMs = 100): Promise<boolean> {
    if (this.revision !== since) return true;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.listeners.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.listeners.add(finish);
    });
    return this.revision !== since;
  }
}

type Handler = Parameters<Queue['createQueueHandler']>[1];
type RunHandler = (
  ...args: [...Parameters<Handler>, RunInputActivity?]
) => ReturnType<Handler>;

/** Serialize a run's input processing and share its active execution within this handler. */
export function withRunInputs(world: World) {
  return (handler: RunHandler): Handler => {
    const sessions = new Map<
      string,
      {
        activity: RunInputActivity;
        admission: Promise<unknown>;
        execution?: Promise<unknown>;
        references: number;
      }
    >();
    return async (message, metadata) => {
      if (HealthCheckPayloadSchema.safeParse(message).success)
        return handler(message, metadata);
      const parsed = WorkflowInvokePayloadSchema.safeParse(message);
      if (!world.capabilities?.invoke || !parsed.success || parsed.data.stepId)
        return handler(message, metadata);
      const input = parsed.data;
      let session = sessions.get(input.runId);
      if (!session) {
        session = {
          activity: new RunInputActivity(),
          admission: Promise.resolve(),
          references: 0,
        };
        sessions.set(input.runId, session);
      }
      const current = session;
      current.references++;
      try {
        if (input.invoke) {
          if (!input.requestId)
            throw new WorkflowRuntimeError('Invocation requestId is required');
          const requestId = input.requestId;
          // What this delivery shares with the others of its run (its place
          // in the admission chain here, the run's execution below) settles
          // as a failure if the delivery watchdog abandons it. Otherwise a
          // hung write would hold the chain, and a hung execution would be
          // joined by its own redelivery, for as long as the process lives.
          // Its wait for the admissions ahead of it is theirs to make
          // progress in: each has its own watchdog.
          const resumeWatchdog = pauseDeliveryWatchdog(JOINED_EXECUTION);
          const decision = untilDeliveryAbandoned(
            current.admission.then(() => {
              resumeWatchdog();
              return trace('workflow.invoke.receive', async (span) => {
                span?.setAttributes({
                  ...Attribute.WorkflowRunId(input.runId),
                  'workflow.invocation.id': requestId,
                });
                const result = await handleInvocation(
                  world,
                  input.runId,
                  requestId,
                  input.input
                );
                if (result.status === 'accepted') current.activity.notify();
                return result;
              });
            })
          );
          current.admission = decision.catch(() => {});
          return await decision;
        }
        if (current.execution) {
          // The executing delivery's watchdog covers this wait, pauses
          // included. If that delivery is abandoned this one fails with its
          // error and is redelivered too.
          const resumeWatchdog = pauseDeliveryWatchdog(JOINED_EXECUTION);
          try {
            return await current.execution;
          } finally {
            resumeWatchdog();
          }
        }
        const execution = untilDeliveryAbandoned(
          handler(message, metadata, current.activity)
        );
        current.execution = execution;
        try {
          return await execution;
        } finally {
          if (current.execution === execution) current.execution = undefined;
        }
      } finally {
        current.references--;
        if (current.references === 0 && sessions.get(input.runId) === current)
          sessions.delete(input.runId);
      }
    };
  };
}
