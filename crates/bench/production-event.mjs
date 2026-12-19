// Hosted storage supplies the run ID for a missing correlation. Only
// lifecycle events and out-of-band step attributes have this implicit
// identity. A workflow attribute, step, wait or hook needs its own ID.
export function operationId({ eventType, eventData, correlationId, runId }) {
  if (
    runId &&
    correlationId === runId &&
    ([
      'run_created',
      'run_started',
      'run_completed',
      'run_failed',
      'run_cancelled',
    ].includes(eventType) ||
      (eventType === 'attr_set' && eventData?.writer?.type === 'step'))
  )
    return undefined;
  return correlationId;
}
