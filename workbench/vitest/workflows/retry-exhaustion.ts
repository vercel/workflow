import { FatalError, RetryableError } from 'workflow';

/** Fails every attempt with a retryable error, so each call uses all its retries. */
export async function alwaysFailingCheck(i: number) {
  'use step';
  throw new RetryableError(`check ${i} failed`, { retryAfter: 1 });
}

/** Fails its first attempt with FatalError, so it never retries. */
export async function rejectedCheck(i: number) {
  'use step';
  throw new FatalError(`check ${i} rejected`);
}

/**
 * Calls a step that always fails `times` times, catching each failure, the
 * way a polling loop that swallows errors does.
 */
export async function retryExhaustionWorkflow(times: number, fatal: boolean) {
  'use workflow';
  let failures = 0;
  for (let i = 0; i < times; i++) {
    try {
      if (fatal) {
        await rejectedCheck(i);
      } else {
        await alwaysFailingCheck(i);
      }
    } catch {
      failures++;
    }
  }
  return failures;
}
