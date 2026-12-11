import { describe, expect, it } from 'vitest';
import type { FlushableStreamState } from '../flushable-stream.js';
import { settleStepStreams } from './step-streams.js';

/** A stream the step still holds: its released writes do not settle it. */
function heldStream(drainBarrier: () => Promise<void>): FlushableStreamState {
  return {
    settleReleasedWrites: async () => false,
    streamEnded: false,
    doneResolved: false,
    pipeError: undefined,
    producedFrames: 0,
    acceptedFrames: 0,
    frameWaiters: [],
    drainBarrier,
  } as unknown as FlushableStreamState;
}

describe('settleStepStreams', () => {
  it('waits for every held stream when one fails to drain', async () => {
    let finishSlow!: () => void;
    const slowDrained = new Promise<void>((resolve) => {
      finishSlow = resolve;
    });
    let settled = false;
    const settling = settleStepStreams([
      heldStream(() => Promise.reject(new Error('write refused'))),
      heldStream(() => slowDrained),
    ]).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    finishSlow();
    await settling;
    expect(settled).toBe(true);
  });

  it('drains held streams before surfacing a released stream failure', async () => {
    let finishHeld!: () => void;
    const heldDrained = new Promise<void>((resolve) => {
      finishHeld = resolve;
    });
    const released = {
      settleReleasedWrites: () => Promise.reject(new Error('write refused')),
    } as unknown as FlushableStreamState;
    let outcome: unknown;
    const settling = settleStepStreams([
      released,
      heldStream(() => heldDrained),
    ]).catch((error: unknown) => {
      outcome = error;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outcome).toBeUndefined();

    finishHeld();
    await settling;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('write refused');
  });
});
