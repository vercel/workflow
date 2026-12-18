// Use the workbench's compiled steps, real retry queue, and in-band fence.
// Drop a write before it reaches the store, or only lose its acknowledgment.
export const scenarios = [false, true].flatMap((resend) =>
  ['step_created', 'step_completed'].flatMap((eventType) =>
    ['before', 'after'].map((when) => ({
      id: `${resend ? 'resend-' : ''}${when}-${eventType}`,
      name: `${resend ? 'resend' : 'redeliver'} ${when} committing ${eventType}`,
      interrupt: { eventType, when, resend },
      workflow: 'runAheadLoopWorkflow',
      input: ['interrupted'],
      env: {
        WORKFLOW_MAX_INLINE_STEPS: eventType === 'step_created' ? '0' : '3',
        WORKFLOW_OPTIMISTIC_INLINE_START: '0',
        WORKFLOW_OPTIMISTIC_BACKGROUND_START: '0',
      },
      expect: { status: 'completed', output: 'c:b:a:interrupted' },
    }))
  )
);
