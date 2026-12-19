// Compiled together with the simulator workbench, never shipped in its book.
import { sleep } from 'workflow';

async function increment(n: number) {
  'use step';
  return n + 1;
}

async function echoBytes(bytes: Uint8Array) {
  'use step';
  return bytes;
}

export async function sequence(count: number, timer: boolean) {
  'use workflow';
  let n = 0;
  for (let i = 0; i < count; i++) n = await increment(n);
  if (!timer) return n;
  await sleep('1s');
  return increment(n);
}

export async function parallel(count: number) {
  'use workflow';
  const jobs = Array.from({ length: count }, (_, i) => increment(i));
  return (await Promise.all(jobs)).reduce((sum, n) => sum + n, 0);
}

// A sum alone cannot detect switched results from out-of-order completions.
export async function orderedParallel(count: number) {
  'use workflow';
  return Promise.all(Array.from({ length: count }, (_, i) => increment(i)));
}

export async function mixedJoin(longMs: number, shortMs: number) {
  'use workflow';
  const [, left, , right] = await Promise.all([
    sleep(longMs),
    increment(1),
    sleep(shortMs),
    increment(2),
  ]);
  return [left, right];
}

export async function binary(bytes: Uint8Array) {
  'use workflow';
  return echoBytes(bytes);
}
