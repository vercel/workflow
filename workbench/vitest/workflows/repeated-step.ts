import { sleep } from 'workflow';

/**
 * Workflows for the repeated-step warning: a polling loop with no stop
 * condition (bounded here so the test ends), and a `Promise.all` fan-out
 * over one step, which must not warn.
 */

export async function checkStatus(attempt: number): Promise<string> {
  'use step';
  return attempt < 1_000_000 ? 'pending' : 'done';
}

export async function processItem(item: number): Promise<number> {
  'use step';
  return item * 2;
}

export async function pollingLoopWorkflow(checks: number, pause = true) {
  'use workflow';

  let status = 'pending';
  let attempt = 0;
  while (status === 'pending' && attempt < checks) {
    status = await checkStatus(attempt);
    attempt++;
    if (pause) await sleep(1);
  }
  return attempt;
}

export async function fanOutWorkflow(items: number) {
  'use workflow';

  const results = await Promise.all(
    Array.from({ length: items }, (_, i) => processItem(i))
  );
  return results.length;
}
