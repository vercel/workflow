// Compiled only by the queue differential's temporary workbench.
import { sleep } from 'workflow';

async function increment(n: number) {
  'use step';
  return n + 1;
}

export async function fanOut(count: number) {
  'use workflow';
  const jobs = Array.from({ length: count }, (_, i) => increment(i));
  return (await Promise.all(jobs)).reduce((sum, n) => sum + n, 0);
}

export async function waitChain() {
  'use workflow';
  await Promise.all([sleep('30s'), sleep('90s'), sleep('60s')]);
  return 'done';
}
