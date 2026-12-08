import { describe, expect, it } from 'vitest';
import {
  DATA_RETENTION_ENV,
  METADATA_RETENTION_ENV,
  resolveRetentionPolicy,
} from './retention-sweep.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('resolveRetentionPolicy', () => {
  it('is off when neither retention is set', () => {
    expect(resolveRetentionPolicy({}, {})).toBeUndefined();
    expect(
      resolveRetentionPolicy(
        {},
        { [DATA_RETENTION_ENV]: '', [METADATA_RETENTION_ENV]: '  ' }
      )
    ).toBeUndefined();
  });

  it('reads each retention from its environment variable, in days', () => {
    expect(resolveRetentionPolicy({}, { [DATA_RETENTION_ENV]: '7' })).toEqual({
      dataRetentionMs: 7 * DAY_MS,
      metadataRetentionMs: undefined,
    });
    expect(
      resolveRetentionPolicy({}, { [METADATA_RETENTION_ENV]: '0.5' })
    ).toEqual({
      dataRetentionMs: undefined,
      metadataRetentionMs: 0.5 * DAY_MS,
    });
  });

  it('prefers the config option over the environment variable', () => {
    expect(
      resolveRetentionPolicy(
        { dataRetentionDays: 2, metadataRetentionDays: 30 },
        { [DATA_RETENTION_ENV]: '7', [METADATA_RETENTION_ENV]: '90' }
      )
    ).toEqual({
      dataRetentionMs: 2 * DAY_MS,
      metadataRetentionMs: 30 * DAY_MS,
    });
  });

  it.each([
    '0',
    '-1',
    'seven',
    '7d',
    'Infinity',
  ])('rejects %j instead of reading it as off', (value) => {
    expect(() =>
      resolveRetentionPolicy({}, { [DATA_RETENTION_ENV]: value })
    ).toThrow(DATA_RETENTION_ENV);
    expect(() =>
      resolveRetentionPolicy({}, { [METADATA_RETENTION_ENV]: value })
    ).toThrow(METADATA_RETENTION_ENV);
  });
});
