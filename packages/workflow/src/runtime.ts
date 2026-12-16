// Host-side side effect: runtime-only imports can still reach getWorldLazy()
// through stream helpers, so register getWorld before exporting runtime APIs.
import '@workflow/core/runtime/world-init';

export {
  type CancellationJob,
  type CancellationJobSnapshot,
  type CancellationJobStreamOptions,
  createWorld,
  getCancellationJob,
  getWorld,
  getWorldHandlers,
  type HealthCheckOptions,
  type HealthCheckResult,
  healthCheck,
  type StartCancellationJobRequest,
  setWorld,
  startCancellationJob,
  workflowEntrypoint,
} from '@workflow/core/runtime';
