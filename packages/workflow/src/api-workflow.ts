export type {
  CancellationJob,
  CancellationJobSnapshot,
  CancellationJobStreamOptions,
  CancelRunOptions,
  DeleteRunDataResult,
  DeleteRunsDataResult,
  Event,
  StartCancellationJobRequest,
  StartOptions,
  StopSleepOptions,
  StopSleepResult,
  WorkflowReadableStreamOptions,
  WorkflowRun,
  WorkflowRunWritableStreamOptions,
} from '@workflow/core/runtime';

export { Run } from '@workflow/core/runtime/run';
export { start } from '@workflow/core/runtime/start';

const workflowStub = (item: string) => {
  throw new Error(
    `The workflow environment doesn't allow this runtime usage of ${item}. Move this call to a step function ("use step") or call it outside the workflow context.`
  );
};

export const getRun = () => workflowStub('getRun');
export const startCancellationJob = () => workflowStub('startCancellationJob');
export const getCancellationJob = () => workflowStub('getCancellationJob');
export const deleteRuns = () => workflowStub('deleteRuns');
export const getHookByToken = () => workflowStub('getHookByToken');
export const resumeHook = () => workflowStub('resumeHook');
export const resumeWebhook = () => workflowStub('resumeWebhook');
export const runStep = () => workflowStub('runStep');
export const registerLifecycleHooks = () => {
  throw new Error(
    'registerLifecycleHooks must be called at host startup, not inside a workflow or step function. Register before handling workflow requests (for example, in instrumentation.ts on Next.js).'
  );
};
export type {
  RunCompletedHookParams,
  RunFailedHookParams,
  WorkflowLifecycleHooks,
} from '@workflow/core/runtime/lifecycle-hooks';
