import { describe, expect, it } from 'vitest';
import { CancellationJobRequestSchema } from './cancellation-jobs.js';

const idempotencyKey = '14bde8f1-f9e8-4d0e-8a7f-020fadbeb51d';
const runId = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCE';
const ids = Array.from(
  { length: 10_001 },
  (_, i) => `wrun_${String(i).padStart(26, '0')}`
);

describe('CancellationJobRequestSchema', () => {
  it('preserves the exact name and accepts both size ceilings', () => {
    const request = {
      idempotencyKey,
      workflowName: ' x ',
      limit: 100_000,
      cancelReason: 'x'.repeat(512),
    };
    expect(CancellationJobRequestSchema.parse(request)).toEqual(request);
    expect(
      CancellationJobRequestSchema.safeParse({
        idempotencyKey,
        runIds: ids.slice(1),
      }).success
    ).toBe(true);
  });

  it.each([
    {},
    { workflowName: '   ' },
    { workflowName: 'x'.repeat(256) },
    { workflowName: 'x', idempotencyKey: undefined },
    { workflowName: 'x', idempotencyKey: 'not-a-uuid' },
    { workflowName: 'x', cancelReason: 'x'.repeat(513) },
    { workflowName: 'x', limit: 0 },
    { workflowName: 'x', limit: 1.5 },
    { workflowName: 'x', limit: 100_001 },
    { workflowName: 'x', status: 'pending' },
    { workflowName: 'x', attributes: { tenant: 'a' } },
    { workflowName: 'x', runIds: [runId] },
    { runIds: [runId], limit: 1 },
    { runIds: [] },
    { runIds: [runId, runId] },
    { runIds: ['wrun_invalid'] },
    { runIds: [`wrun_8${'0'.repeat(25)}`] },
    { runIds: ids },
  ])('rejects an invalid or ambiguous selection (#%#)', (input) => {
    expect(
      CancellationJobRequestSchema.safeParse({ idempotencyKey, ...input })
        .success
    ).toBe(false);
  });
});
