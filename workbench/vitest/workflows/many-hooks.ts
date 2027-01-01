import { createHook } from 'workflow';

export async function parallelHooksWorkflow(prefix: string, count: number) {
  'use workflow';

  return await Promise.all(
    Array.from({ length: count }, (_, i) =>
      createHook<number>({ token: `${prefix}:${i}` })
    )
  );
}

export async function sequentialHooksWorkflow(prefix: string, count: number) {
  'use workflow';

  const received: number[] = [];
  for (let i = 0; i < count; i++) {
    received.push(await createHook<number>({ token: `${prefix}:${i}` }));
  }
  return received;
}
