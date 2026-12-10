import type { Hook, SystemHookOptions } from '../create-hook.js';
import { childAbortToken } from '../runtime/abort-subscription-token.js';
import type { SerializableSpecial } from '../serialization/types.js';
import { WorkflowAbortSignal } from './abort-controller.js';

// Shared with the workflow-side revivers in serialization.ts.
export const REVIVE_ABORT_SIGNAL = Symbol.for('WORKFLOW_REVIVE_ABORT_SIGNAL');

type AbortReceipt = { aborted: true; reason?: unknown };

/** Bind a workflow-owned signal passed through start() to this child's log. */
export function createAbortSubscriptions(
  runId: string,
  createHook: (options: SystemHookOptions) => Hook<AbortReceipt>,
  register: (
    sourceRunId: string,
    hookToken: string,
    sourceHookId?: string
  ) => Promise<AbortReceipt | null>,
  onError: (error: Error) => void
) {
  let signals: Map<string, WorkflowAbortSignal> | undefined;
  let registrations: Promise<void>[] | undefined = [];
  return {
    revive(value: SerializableSpecial['AbortSignal']) {
      const { streamName, hookToken, sourceRunId, sourceHookId } = value;
      const existing = signals?.get(hookToken);
      if (existing) return existing;
      const signal = new WorkflowAbortSignal(
        streamName,
        hookToken,
        sourceRunId,
        sourceHookId
      );
      if (value.aborted) {
        signal._setAborted(value.reason);
      } else if (registrations && sourceRunId && sourceRunId !== runId) {
        signals ??= new Map();
        signals.set(hookToken, signal);
        const token = childAbortToken(runId, hookToken);
        const hook = createHook({ token, isSystem: true });
        void hook
          .then((receipt) => signal._setAborted(receipt.reason))
          .catch(onError);
        registrations.push(
          hook.getConflict().then(async (conflict) => {
            if (conflict)
              throw new Error(
                'The child abort subscription token is already in use.'
              );
            // Publish our address only after the hook accepts resumes. If the
            // source already aborted, the step returns its recorded reason.
            const receipt = await register(
              sourceRunId,
              hookToken,
              sourceHookId
            );
            if (receipt) signal._setAborted(receipt.reason);
          })
        );
      }
      return signal;
    },
    finishInput() {
      const pending = registrations;
      registrations = undefined;
      return pending?.length ? Promise.all(pending) : undefined;
    },
  };
}
