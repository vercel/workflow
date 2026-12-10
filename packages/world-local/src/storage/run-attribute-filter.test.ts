/**
 * `runs.list({ attributes })`: the shared conformance suite, plus what is
 * specific to world-local's `run_attributes` index: it is kept in step with
 * the run through `experimentalSetAttributes`, `deleteDataMany`, zero
 * retention and `clear()`, and the migration that adds it indexes the runs
 * already in the database.
 */

import { mkdtempSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type AnyEventRequest,
  SPEC_VERSION_CURRENT,
  type Storage,
} from '@workflow/world';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAttributeFilterConformance } from '../../../world/src/test-support/run-attribute-filter-conformance.js';
import { databaseFor } from '../db/index.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { createWorld } from '../index.js';
import { createStorage } from '../storage.js';
import { createRun, updateRun } from '../test-helpers.js';

describe('conformance', () => {
  // Created at collection time: the suite reads the capabilities to pick its
  // tests before any hook runs.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wl-attr-filter-'));
  const storage = createStorage(dir);
  const world = createWorld({ dataDir: dir });
  afterAll(async () => {
    await world.close?.();
    databaseFor(dir).close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  runAttributeFilterConformance({
    name: 'world-local',
    storage: () => storage,
    capabilities: () => world.capabilities,
    newRunId: () => null,
  });
});

describe('run attribute index (world-local)', () => {
  let dir: string;
  let storage: Storage;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wl-attr-index-'));
    storage = createStorage(dir);
  });
  afterEach(async () => {
    databaseFor(dir).close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const newRun = (attributes: Record<string, string>) =>
    createRun(storage, {
      deploymentId: 'dpl_test',
      workflowName: 'attrWorkflow',
      input: new Uint8Array([1]),
      attributes,
    });

  const listIds = async (attributes: Record<string, string>) =>
    (await storage.runs.list({ attributes, resolveData: 'none' })).data.map(
      (run) => run.runId
    );

  it('follows runs.experimentalSetAttributes', async () => {
    const run = await newRun({ order: '7' });
    await storage.runs.experimentalSetAttributes!(run.runId, [
      { key: 'order', value: '8' },
    ]);
    expect(await listIds({ order: '8' })).toEqual([run.runId]);
    expect(await listIds({ order: '7' })).toEqual([]);
  });

  it('keeps a run whose data was deleted on demand findable, as runs.list keeps it listed', async () => {
    const run = await newRun({ order: '7' });
    await updateRun(storage, run.runId, 'run_started');
    await updateRun(storage, run.runId, 'run_completed', {
      output: new Uint8Array([2]),
    });
    await storage.runs.deleteDataMany!({ runIds: [run.runId] });
    expect(await listIds({ order: '7' })).toEqual([run.runId]);
  });

  it('keeps a zero-retention run findable after it finishes', async () => {
    const run = await createRun(storage, {
      deploymentId: 'dpl_test',
      workflowName: 'attrWorkflow',
      input: new Uint8Array([1]),
      attributes: { order: '7', $retention: '0' },
      allowReservedAttributes: true,
    } as Parameters<typeof createRun>[1]);
    await updateRun(storage, run.runId, 'run_started');
    await updateRun(storage, run.runId, 'run_completed', {
      output: new Uint8Array([2]),
    });
    expect((await storage.runs.get(run.runId)).expiredAt).toBeDefined();
    expect(await listIds({ order: '7' })).toEqual([run.runId]);
  });

  it('drops runs removed by clear(), and only those', async () => {
    const tagged = createWorld({ dataDir: dir, tag: 'a' });
    const kept = await newRun({ order: '7' });
    const removed = await tagged.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId: 'dpl_test',
        workflowName: 'attrWorkflow',
        input: new Uint8Array([1]),
        attributes: { order: '7' },
      },
    } as AnyEventRequest);
    expect(
      (await tagged.runs.list({ attributes: { order: '7' } })).data
        .map((r) => r.runId)
        .sort()
    ).toEqual([kept.runId, removed.run!.runId].sort());

    await tagged.clear();
    await tagged.close?.();

    expect(await listIds({ order: '7' })).toEqual([kept.runId]);
    expect(databaseFor(dir).all('SELECT run_id FROM run_attributes')).toEqual([
      { run_id: kept.runId },
    ]);

    const untagged = createWorld({ dataDir: dir });
    await untagged.clear();
    await untagged.close?.();
    expect(databaseFor(dir).all('SELECT run_id FROM run_attributes')).toEqual(
      []
    );
  });

  it('indexes the runs written before the index existed', async () => {
    const a = await newRun({ order: '7', region: 'eu' });
    await newRun({ order: '8' });
    // Put the database back to the schema before `run_attributes`.
    const db = databaseFor(dir);
    db.exec('DROP TABLE run_attributes');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.close();

    const reopened = createStorage(dir);
    expect(
      (
        await reopened.runs.list({ attributes: { order: '7', region: 'eu' } })
      ).data.map((r) => r.runId)
    ).toEqual([a.runId]);
  });
});
