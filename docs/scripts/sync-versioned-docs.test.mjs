import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseStableVersion,
  resolveChannel,
  resolveMaxArchivedMinors,
  selectDocsVersions,
} from './sync-versioned-docs.mjs';

describe('selectDocsVersions', () => {
  const versions = [
    '4.8.19',
    '5.0.0-beta.58',
    '5.0.0',
    '5.0.1',
    '5.1.0',
    '5.2.0',
    '5.2.3',
    '5.2.1',
    '5.3.0-rc.1',
    '5.3.0',
    '5.4.0',
  ];

  it('archives the newest stable patch of each earlier minor, newest first', () => {
    const { current, archived } = selectDocsVersions({
      versions,
      latest: '5.4.0',
    });
    assert.equal(current.version, '5.4.0');
    assert.deepEqual(
      archived.map(({ id, version }) => [id, version]),
      [
        ['v5.3', '5.3.0'],
        ['v5.2', '5.2.3'],
        ['v5.1', '5.1.0'],
        ['v5.0', '5.0.1'],
      ]
    );
  });

  it('never archives the latest minor, other majors, or prereleases', () => {
    const { archived } = selectDocsVersions({
      versions: [...versions, '5.4.1', '6.0.0-beta.1'],
      latest: '5.4.1',
    });
    const ids = archived.map(({ id }) => id);
    assert.ok(!ids.includes('v5.4'));
    assert.ok(ids.every((id) => id.startsWith('v5.')));
  });

  it('caps the number of archived minors', () => {
    const { archived } = selectDocsVersions({
      versions,
      latest: '5.4.0',
      maxArchivedMinors: 2,
    });
    assert.deepEqual(
      archived.map(({ id }) => id),
      ['v5.3', 'v5.2']
    );
  });

  it('rejects a prerelease latest tag', () => {
    assert.throws(() =>
      selectDocsVersions({ versions, latest: '6.0.0-beta.1' })
    );
  });
});

describe('parseStableVersion', () => {
  it('parses x.y.z and rejects prereleases', () => {
    assert.deepEqual(parseStableVersion('5.10.2'), {
      version: '5.10.2',
      major: 5,
      minor: 10,
      patch: 2,
    });
    assert.equal(parseStableVersion('5.0.0-beta.1'), null);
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
    assert.throws(() => resolveChannel({ WORKFLOW_DOCS_CHANNEL: 'beta' }));
  });
});

describe('resolveMaxArchivedMinors', () => {
  it('defaults to every minor and accepts a non-negative integer', () => {
    assert.equal(resolveMaxArchivedMinors({}), Number.POSITIVE_INFINITY);
    assert.equal(
      resolveMaxArchivedMinors({ WORKFLOW_DOCS_ARCHIVED_MINORS: 'all' }),
      Number.POSITIVE_INFINITY
    );
    assert.equal(
      resolveMaxArchivedMinors({ WORKFLOW_DOCS_ARCHIVED_MINORS: '3' }),
      3
    );
    assert.throws(() =>
      resolveMaxArchivedMinors({ WORKFLOW_DOCS_ARCHIVED_MINORS: '-1' })
    );
  });
});
