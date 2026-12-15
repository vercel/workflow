import { globalSingleton } from '@workflow/utils';
import { runtimeLogger } from '../logger.js';

const snapshotWarnings = globalSingleton(
  '@workflow/core//quickjsSnapshotWarnings',
  1,
  () => new Set<string>()
);

/** Log a snapshot warning once per process per key. */
export function warnOnce(key: string, log: () => void): void {
  if (snapshotWarnings.has(key)) return;
  snapshotWarnings.add(key);
  log();
}

export function warnDictionaryFailure(error: unknown): undefined {
  warnOnce('snapshot-dictionary', () =>
    runtimeLogger.warn(
      'QuickJS baseline dictionary preparation failed; falling back to full replay on restore or ordinary compression on save',
      { error }
    )
  );
  return undefined;
}
