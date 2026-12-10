import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseStableVersion,
  resolveChannel,
  resolvePublishedRelease,
  shouldSyncCanary,
} from './sync-release-docs.mjs';

describe('parseStableVersion', () => {
  it('parses x.y.z', () => {
    assert.deepEqual(parseStableVersion('5.10.2'), {
      version: '5.10.2',
      major: 5,
      minor: 10,
      patch: 2,
    });
  });

  it('rejects prereleases and a missing dist-tag', () => {
    assert.equal(parseStableVersion('5.0.0-beta.1'), null);
    assert.equal(parseStableVersion(undefined), null);
  });
});

describe('resolveChannel', () => {
  it('pins production to the release and serves the working tree elsewhere', () => {
    assert.equal(resolveChannel({ VERCEL_ENV: 'production' }), 'release');
    assert.equal(resolveChannel({ VERCEL_ENV: 'preview' }), 'main');
    assert.equal(resolveChannel({}), 'main');
  });

  it('honors an explicit channel and rejects unknown ones', () => {
    assert.equal(
      resolveChannel({
        VERCEL_ENV: 'production',
        WORKFLOW_DOCS_CHANNEL: 'main',
      }),
      'main'
    );
    assert.equal(
      resolveChannel({
        VERCEL_ENV: 'preview',
        WORKFLOW_DOCS_CHANNEL: 'release',
      }),
      'release'
    );
    assert.throws(() => resolveChannel({ WORKFLOW_DOCS_CHANNEL: 'beta' }));
  });
});

describe('shouldSyncCanary', () => {
  it('serves canary on every Vercel deployment, previews included', () => {
    assert.equal(
      shouldSyncCanary({ channel: 'main', env: { VERCEL: '1' }, argv: [] }),
      true
    );
    assert.equal(
      shouldSyncCanary({ channel: 'release', env: { VERCEL: '1' }, argv: [] }),
      true
    );
  });

  it('skips canary for a local main-channel build unless asked', () => {
    assert.equal(
      shouldSyncCanary({ channel: 'main', env: {}, argv: [] }),
      false
    );
    assert.equal(
      shouldSyncCanary({ channel: 'main', env: {}, argv: ['--canary'] }),
      true
    );
    assert.equal(
      shouldSyncCanary({ channel: 'release', env: {}, argv: [] }),
      true
    );
  });
});

describe('resolvePublishedRelease', () => {
  const run = (treeVersion, latests, timeoutMs = 60_000) => {
    let calls = 0;
    const sleeps = [];
    return resolvePublishedRelease({
      treeVersion,
      fetchLatest: async () => ({
        latest: latests[Math.min(calls++, latests.length - 1)],
      }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      timeoutMs,
      intervalMs: 15_000,
      log: () => {},
    }).then((result) => ({ version: result.current.version, calls, sleeps }));
  };

  it('does not wait when the working tree matches or trails npm', async () => {
    assert.deepEqual(await run('5.9.3', ['5.9.3']), {
      version: '5.9.3',
      calls: 1,
      sleeps: [],
    });
    assert.equal((await run('5.9.2', ['5.9.3'])).calls, 1);
  });

  it('waits for a release commit to be published', async () => {
    const result = await run('5.10.0', ['5.9.3', '5.9.3', '5.10.0']);
    assert.equal(result.version, '5.10.0');
    assert.deepEqual(result.sleeps, [15_000, 15_000]);
  });

  it('falls back to the published release when the publish never lands', async () => {
    const result = await run('5.10.0', ['5.9.3'], 30_000);
    assert.equal(result.version, '5.9.3');
    assert.deepEqual(result.sleeps, [15_000, 15_000]);
  });

  it('never waits for a prerelease working tree', async () => {
    assert.equal((await run('6.0.0-beta.1', ['5.9.3'])).calls, 1);
  });

  it('rejects a prerelease latest tag', async () => {
    await assert.rejects(run('5.9.3', ['6.0.0-beta.1']));
  });
});
