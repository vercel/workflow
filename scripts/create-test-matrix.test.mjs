import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMatrices } from './create-test-matrix.mjs';

const { dev, prod, postgres } = buildMatrices();
const lanes = { dev, prod, postgres };

const stableNodeLegs = (lane) =>
  lane.app.filter((leg) => leg.vm === 'node' && !leg.canary);
const sorted = (values) => [...values].sort();
const pipelines = new Set(dev.app.map((leg) => leg.pipeline));

test('dev and prod run every app on node', () => {
  const devApps = stableNodeLegs(dev).map((leg) => leg.name);
  assert.equal(new Set(devApps).size, devApps.length);
  assert.deepEqual(
    stableNodeLegs(prod).map((leg) => leg.name),
    devApps
  );
  for (const leg of dev.app) {
    assert.ok(leg.pipeline, `${leg.name} has no pipeline`);
    assert.ok(leg.generatedWorkflowPath, `${leg.name} has no dev test config`);
  }
});

// A pipeline added with a new app gets a Postgres leg without anyone having
// to remember to list it.
test('the Postgres lane runs one node leg per pipeline', () => {
  assert.deepEqual(
    sorted(stableNodeLegs(postgres).map((leg) => leg.pipeline)),
    sorted(pipelines)
  );
});

test('every lane runs a Next.js canary leg on node', () => {
  for (const [name, lane] of Object.entries(lanes)) {
    const canary = lane.app.filter((leg) => leg.canary);
    assert.ok(canary.length > 0, `${name} has no canary leg`);
    for (const leg of canary) {
      assert.equal(leg.vm, 'node');
      assert.match(leg.name, /^nextjs-/);
    }
  }
});

test('every lane runs QuickJS, and prod and Postgres its snapshot leg', () => {
  for (const [name, lane] of Object.entries(lanes)) {
    const quickjs = lane.app.filter((leg) => leg.vm === 'quickjs');
    assert.ok(
      quickjs.some((leg) => !leg.snapshotThreshold),
      `${name} has no QuickJS leg`
    );
    assert.equal(
      quickjs.some((leg) => leg.snapshotThreshold),
      name !== 'dev',
      `${name} snapshot leg`
    );
  }
});

const legName = (leg) => `${leg.name}/${leg.canary ? 'canary' : 'stable'}`;
const legNames = (lane, vm) =>
  lane.app
    .filter((leg) => leg.vm === vm && !leg.snapshotThreshold)
    .map(legName);

test('the all-apps QuickJS option runs every leg of every lane on both engines', () => {
  const widened = buildMatrices({ allAppsQuickJS: true });
  for (const [name, lane] of Object.entries(widened)) {
    assert.deepEqual(legNames(lane, 'node'), legNames(lanes[name], 'node'));
    assert.deepEqual(legNames(lane, 'quickjs'), legNames(lane, 'node'), name);
  }
});

test('the all-apps Postgres option runs the Postgres lane on the prod lane apps', () => {
  const widened = buildMatrices({ allAppsPostgres: true });
  assert.deepEqual(widened.dev, dev);
  assert.deepEqual(widened.prod, prod);
  assert.deepEqual(legNames(widened.postgres, 'node'), legNames(prod, 'node'));
  assert.deepEqual(
    legNames(widened.postgres, 'quickjs'),
    legNames(postgres, 'quickjs')
  );
});

test('both options together make every lane a full cross-product', () => {
  const widened = buildMatrices({
    allAppsQuickJS: true,
    allAppsPostgres: true,
  });
  assert.deepEqual(
    widened.postgres.app.map((leg) => `${legName(leg)}/${leg.runLabel}`),
    widened.prod.app.map((leg) => `${legName(leg)}/${leg.runLabel}`)
  );
});

// dev.test.ts is engine-independent, so one QuickJS leg runs it.
test('dev tests run on every node leg and one QuickJS leg', () => {
  for (const options of [{}, { allAppsQuickJS: true }]) {
    const legs = buildMatrices(options).dev.app;
    assert.ok(legs.filter((leg) => leg.vm === 'node').every((l) => l.devTests));
    assert.deepEqual(
      legs.filter((leg) => leg.vm === 'quickjs' && leg.devTests).map(legName),
      ['nextjs-turbopack/stable']
    );
  }
});

// The labels name the jobs and their result artifacts.
test('leg labels are unique within a lane', () => {
  for (const options of [{}, { allAppsQuickJS: true, allAppsPostgres: true }])
    for (const [name, lane] of Object.entries(buildMatrices(options))) {
      for (const key of ['runLabel', 'artifactSuffix']) {
        const labels = lane.app.map((leg) => `${leg.name}/${leg[key]}`);
        assert.equal(new Set(labels).size, labels.length, `${name} ${key}`);
      }
    }
});
