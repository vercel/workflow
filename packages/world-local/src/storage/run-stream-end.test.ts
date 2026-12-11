/**
 * A finished run's `getWritable()` streams end in the transaction of its
 * last activity (see `endSettledRunStreams`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { getRunWritableStreamName } from '@workflow/world/run-streams';
import { afterAll, expect, it } from 'vitest';
import { runStreamEndConformance } from '../../../world/src/test-support/run-stream-end-conformance.js';
import { databaseFor } from '../db/index.js';
import { createStreamer } from '../streamer.js';
import { createStorage } from './index.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    databaseFor(dir).close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function freshWorld() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wl-stream-end-'));
  dirs.push(dir);
  return {
    dir,
    events: createStorage(dir).events,
    streams: createStreamer(dir).streams,
  };
}

runStreamEndConformance({
  name: 'world-local',
  world: freshWorld,
  newRunId: () => null,
  atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
});

it('a stream its step ended keeps its one end marker', async () => {
  const { dir, events, streams } = freshWorld();
  const created = await events.create('', {
    eventType: 'run_created',
    eventData: {
      deploymentId: 'dpl_stream_end',
      workflowName: 'streamEnd',
      input: new Uint8Array([1]),
    },
  } as never);
  const runId = created.event?.runId as string;
  const name = getRunWritableStreamName(runId);
  await streams.write(runId, name, 'a');
  await streams.close(runId, name);
  await events.create(runId, {
    eventType: 'run_completed',
    eventData: { output: new Uint8Array([1]) },
  } as never);
  expect(
    databaseFor(dir).all(
      'SELECT idx FROM stream_chunks WHERE name = ? AND eof = 1',
      name
    )
  ).toHaveLength(1);
});
