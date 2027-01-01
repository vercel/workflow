import {
  createRunStateHydrator,
  hydrateResourceIOAsync,
  lockEventsToLockEntity,
  type RunStateHydrator,
  rateEventsToRateEntity,
  type SpanSelectionInfo,
  stepEventsToStepEntity,
  waitEventsToWaitEntity,
} from '@workflow/web-shared';
import {
  type Event,
  type Hook,
  isSlotEventId,
  isStepEventType,
  isTerminalStepEventType,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type Step,
  type WorkflowRun,
} from '@workflow/world';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  unwrapOrThrow,
  WorkflowWebAPIError,
} from '~/lib/client/workflow-errors';
import {
  fetchEvent,
  fetchEvents,
  fetchHook,
  fetchRun,
  fetchStep,
} from '~/lib/rpc-client';
import type { EnvMap } from '~/lib/types';

type StepTrace = {
  events: readonly Event[] | null;
  expiredAt?: Date;
};

function matchesTraceEvent(event: Event, expected: Event): boolean {
  return (
    event.eventId === expected.eventId &&
    event.eventType === expected.eventType &&
    event.runId === expected.runId &&
    event.correlationId === expected.correlationId
  );
}

function selectStepEvents(
  traceEvents: readonly Event[],
  runId: string,
  stepId: string
) {
  const events = traceEvents
    .filter(
      (event) =>
        event.runId === runId &&
        event.correlationId === stepId &&
        isStepEventType(event.eventType)
    )
    .toSorted((a, b) => a.eventId.localeCompare(b.eventId));
  const creation = events[0];
  if (
    !creation ||
    (creation.specVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR ||
    (creation.eventType !== 'step_created' &&
      !(creation.eventType === 'step_started' && creation.eventData?.inline)) ||
    !events.every((event) => isSlotEventId(event.eventId))
  ) {
    return;
  }

  // The first terminal event in log order wins. Retries use the step lookup
  // so its retry timing and previous error are preserved.
  const terminal = events.find((event) =>
    isTerminalStepEventType(event.eventType)
  );
  if (!terminal) return;
  const preceding = events.slice(0, events.indexOf(terminal));
  if (preceding.some((event) => event.eventType === 'step_retrying')) return;
  const step = stepEventsToStepEntity([...preceding, terminal]);
  if (!step) return;
  const attempt = preceding.filter(
    (event) => event.eventType === 'step_started'
  ).length;
  return { creation, terminal, step: { ...step, attempt } };
}

async function fetchStepFromTrace(
  env: EnvMap,
  trace: StepTrace,
  runId: string,
  stepId: string
): Promise<Step | undefined> {
  // A finished run may carry a future expiry date.
  if (
    !trace.events ||
    (trace.expiredAt && !(new Date(trace.expiredAt).getTime() > Date.now()))
  ) {
    return;
  }
  const selected = selectStepEvents(trace.events, runId, stepId);
  if (!selected) return;
  const { creation, terminal, step } = selected;

  try {
    const [input, outcome] = await Promise.all([
      unwrapOrThrow(fetchEvent(env, runId, creation.eventId, 'all')),
      unwrapOrThrow(fetchEvent(env, runId, terminal.eventId, 'all')),
    ]);
    if (
      !matchesTraceEvent(input, creation) ||
      !matchesTraceEvent(outcome, terminal) ||
      (input.eventType !== 'step_created' &&
        input.eventType !== 'step_started') ||
      input.eventData?.input === undefined
    ) {
      return;
    }

    if (
      outcome.eventType === 'step_completed' &&
      outcome.eventData?.result !== undefined
    ) {
      return {
        ...step,
        input: input.eventData.input,
        output: outcome.eventData.result,
      };
    }
    if (
      outcome.eventType === 'step_failed' &&
      outcome.eventData?.error !== undefined
    ) {
      return {
        ...step,
        input: input.eventData.input,
        error: outcome.eventData.error,
      };
    }
  } catch {
    // An unavailable event payload is not a reason to break the sidebar.
  }
}

// Helper function to fetch resource and get correlation ID
async function fetchResourceWithCorrelationId(
  env: EnvMap,
  resource: 'run' | 'step' | 'hook',
  resourceId: string,
  options: {
    runId?: string;
    resolveData?: 'none' | 'all';
  } = {}
): Promise<{
  data: WorkflowRun | Step | Hook;
  correlationId: string;
}> {
  const resolveData = options.resolveData ?? 'all';
  let resourceData: WorkflowRun | Step | Hook;
  let correlationId: string;

  if (resource === 'run') {
    resourceData = await unwrapOrThrow(fetchRun(env, resourceId, resolveData));
    correlationId = (resourceData as WorkflowRun).runId;
  } else if (resource === 'step') {
    const { runId } = options;
    if (!runId) {
      throw new WorkflowWebAPIError('runId is required for step resource', {
        layer: 'client',
      });
    }
    resourceData = await unwrapOrThrow(
      fetchStep(env, runId, resourceId, resolveData)
    );
    correlationId = (resourceData as Step).stepId;
  } else if (resource === 'hook') {
    resourceData = await unwrapOrThrow(fetchHook(env, resourceId, resolveData));
    correlationId = (resourceData as Hook).hookId;
  } else {
    throw new WorkflowWebAPIError(`Unknown resource type: ${resource}`, {
      layer: 'client',
    });
  }

  return { data: resourceData, correlationId };
}

/**
 * Rebuilds a run's frozen state inputs and outputs from its history, read
 * once on first need. Keep one per run on screen.
 */
export function createRunStateHydratorForEnv(
  env: EnvMap,
  runId: string
): RunStateHydrator {
  return createRunStateHydrator({
    loadRunInput: async () =>
      (await unwrapOrThrow(fetchRun(env, runId, 'all'))).input,
    loadEvents: async (cursor) =>
      unwrapOrThrow(
        fetchEvents(env, runId, {
          cursor,
          sortOrder: 'asc',
          limit: 1000,
          withData: true,
        })
      ),
  });
}

export async function fetchSpanDetailResource(
  env: EnvMap,
  selection: SpanSelectionInfo,
  options: {
    encryptionKey?: Uint8Array;
    stateHydrator?: RunStateHydrator;
    stepTrace?: StepTrace;
  } = {}
): Promise<WorkflowRun | Step | Hook | Event> {
  const { resource, resourceId, runId } = selection;
  const { encryptionKey, stateHydrator, stepTrace } = options;
  const hydrate = async <T>(value: T): Promise<T> =>
    stateHydrator
      ? stateHydrator.hydrate(value, encryptionKey)
      : hydrateResourceIOAsync(value, encryptionKey);

  if (resource === 'hook') {
    const result = await unwrapOrThrow(fetchHook(env, resourceId, 'all'));
    return hydrate(result);
  }

  if (resource === 'sleep' || resource === 'rate' || resource === 'lock') {
    if (!runId) {
      throw new WorkflowWebAPIError(
        `runId is required for loading ${resource} details`,
        { layer: 'client' }
      );
    }
    const result = await unwrapOrThrow(
      fetchEvents(env, runId, { sortOrder: 'asc', limit: 1000, withData: true })
    );
    // `correlationId` is a top-level event field, untouched by hydration, so
    // filter first and only hydrate this entity's own events. Hydrating the
    // whole page would needlessly decrypt every event in the run when a key
    // is present.
    const correlatedEvents = await Promise.all(
      (result.data as unknown as Event[])
        .filter((e) => e.correlationId === resourceId)
        .map(hydrate)
    );
    const data =
      resource === 'sleep'
        ? waitEventsToWaitEntity(correlatedEvents)
        : resource === 'rate'
          ? rateEventsToRateEntity(correlatedEvents)
          : lockEventsToLockEntity(correlatedEvents);
    if (data === null) {
      throw new WorkflowWebAPIError(
        `Failed to load ${resource} details: missing required event data`,
        { layer: 'client' }
      );
    }
    return data as unknown as Event;
  }

  if (resource === 'step' && runId && stepTrace) {
    const step = await fetchStepFromTrace(env, stepTrace, runId, resourceId);
    if (step) return hydrate(step);
  }

  const { data } = await fetchResourceWithCorrelationId(
    env,
    resource,
    resourceId,
    {
      runId,
    }
  );
  return hydrate(data);
}

/**
 * Returns (and keeps up-to-date) data inherent to a specific run/step/hook,
 * resolving input/output/metadata, AND loading all related events with full event data.
 */
export function useWorkflowResourceData(
  env: EnvMap,
  resource: SpanSelectionInfo['resource'],
  resourceId: string,
  options: {
    refreshInterval?: number;
    runId?: string;
    /** If false, skip fetching (useful when data is provided externally) */
    enabled?: boolean;
    /** Encryption key for decrypting encrypted data fields */
    encryptionKey?: Uint8Array;
  } = {}
) {
  const { refreshInterval = 0, runId, enabled = true, encryptionKey } = options;

  const [data, setData] = useState<WorkflowRun | Step | Hook | Event | null>(
    null
  );
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);

  const prevSelectionRef = useRef('');

  const fetchData = useCallback(async () => {
    if (!enabled) {
      setLoading(false);
      return;
    }

    // Only clear data when the selection actually changes (different
    // resource/id). Re-fetches for the same selection (e.g. encryption
    // key change) keep the previous data visible to avoid flicker.
    const selectionKey = `${resource}:${resourceId}`;
    if (selectionKey !== prevSelectionRef.current) {
      setData(null);
      prevSelectionRef.current = selectionKey;
    }
    setError(null);
    setLoading(true);
    try {
      const result = await fetchSpanDetailResource(
        env,
        { resource, resourceId, runId },
        { encryptionKey }
      );
      setData(result);
    } catch (err: unknown) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [env, resource, resourceId, runId, enabled, encryptionKey]);

  // Initial load
  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Refresh interval
  useEffect(() => {
    if (!refreshInterval || refreshInterval <= 0) {
      return;
    }

    const interval = setInterval(fetchData, refreshInterval);
    return () => clearInterval(interval);
  }, [refreshInterval, fetchData]);

  return {
    data,
    loading,
    error,
    refresh: fetchData,
  };
}
