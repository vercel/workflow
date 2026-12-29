import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { streamsConformance } from '../../world/src/test-support/streams-conformance.js';
import { databaseFor } from './db/index.js';
import { createStreamer } from './streamer.js';

// One data directory for the suite: every test writes streams of its own.
const testDir = mkdtempSync(path.join(os.tmpdir(), 'wl-streams-conformance-'));

afterAll(() => {
  databaseFor(testDir).close();
  rmSync(testDir, { recursive: true, force: true });
});

streamsConformance({
  name: 'world-local',
  streams: () => createStreamer(testDir).streams,
  // A second instance on the same data directory, as another process has.
  secondStreams: () => createStreamer(testDir).streams,
});
