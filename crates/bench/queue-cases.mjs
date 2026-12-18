// Keep this book independent of the runtime fixes under review.
export const extraWorkflows = new URL('./queue-workflows.ts', import.meta.url);

const chain = {
  workflow: 'waitChain',
  expect: { status: 'completed', output: 'done' },
};
const retry = {
  workflow: 'retryingWorkflow',
  input: ['payment'],
  expect: { status: 'completed', output: 'payment:ok-on-attempt-3' },
};
const background = {
  workflow: 'oneStepWorkflow',
  env: { WORKFLOW_MAX_INLINE_STEPS: '0' },
  expect: { status: 'completed', output: null },
};
const failureCases = ['before', 'after'].flatMap((when) =>
  [
    ['step', background, 1],
    ['retry', retry, 1],
    ['timer', chain, 1],
    ['successor', chain, 2],
  ].map(([kind, spec, nth]) => ({
    ...spec,
    id: `${when}-${kind}-publish`,
    publishFailure: { when, nth, step: spec !== chain },
  }))
);

export const scenarios = [
  { id: 'timer-chain', ...chain },
  {
    id: 'mixed-fan-out',
    workflow: 'fanOut',
    input: [20],
    env: { WORKFLOW_MAX_INLINE_STEPS: '2' },
    expect: { status: 'completed', output: 210 },
  },
  {
    id: 'background-retries',
    ...retry,
    env: { WORKFLOW_MAX_INLINE_STEPS: '0' },
  },
  ...failureCases,
].map((spec) => ({ name: spec.id, ...spec }));
