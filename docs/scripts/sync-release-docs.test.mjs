import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseStableVersion,
  resolveChannel,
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
