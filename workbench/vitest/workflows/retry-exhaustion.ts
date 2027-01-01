import { FatalError, getStepMetadata, RetryableError } from 'workflow';

/** Fails every attempt with a retryable error, so each call uses all its retries. */
export async function alwaysFailingCheck(i: number) {
  'use step';
  throw new RetryableError(`check ${i} failed`, { retryAfter: 1 });
}
// One retry keeps the test fast; the warning reads maxRetries from here.
alwaysFailingCheck.maxRetries = 1;

/**
 * Retries once, then fails with FatalError: the step chose to stop, so it
 * did not run out of retries.
 */
export async function retryThenRejectCheck(i: number) {
  'use step';
  if (getStepMetadata().attempt === 1) {
    throw new RetryableError(`check ${i} failed`, { retryAfter: 1 });
  }
  throw new FatalError(`check ${i} rejected`);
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
export async function retryExhaustionWorkflow(
  times: number,
  mode: 'exhaust' | 'fatal' | 'retryThenFatal'
) {
  'use workflow';
  let failures = 0;
  for (let i = 0; i < times; i++) {
    try {
      if (mode === 'fatal') {
        await rejectedCheck(i);
      } else if (mode === 'retryThenFatal') {
        await retryThenRejectCheck(i);
      } else {
        await alwaysFailingCheck(i);
      }
    } catch {
      failures++;
    }
  }
  return failures;
}
