/**
 * The streams a run writes with `getWritable()`, by name.
 *
 * A World ends these when the run is over (see {@link isRunWritableStream}).
 * Other streams of a run are not among them: a stream a step returned or
 * passed on is piped by its producer, which may still be writing after the
 * run ended and ends it itself, and an abort signal's stream
 * (`strm_{id}_system_abort`) is written and ended by its own writers.
 */

/**
 * The name of a run's `getWritable()` stream: `strm_{ULID}_user` for the
 * default stream, `strm_{ULID}_user_{base64url(namespace)}` for a namespaced
 * one. The "user" segment keeps them apart from system-defined streams, and
 * the namespace is encoded because it may hold characters a World's keys
 * cannot.
 */
export function getRunWritableStreamName(
  runId: string,
  namespace?: string
): string {
  const name = `${runId.replace('wrun_', 'strm_')}_user`;
  if (!namespace) return name;
  return `${name}_${Buffer.from(namespace, 'utf-8').toString('base64url')}`;
}

/** Whether `name` is one of the run's `getWritable()` streams. */
export function isRunWritableStream(runId: string, name: string): boolean {
  const prefix = getRunWritableStreamName(runId);
  return name === prefix || name.startsWith(`${prefix}_`);
}
