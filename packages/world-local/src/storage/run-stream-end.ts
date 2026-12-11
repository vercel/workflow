import { isRunWritableStream } from '@workflow/world/run-streams';
import type { Database } from '../db/index.js';

/**
 * Ends a finished run's `getWritable()` streams that are still open, once
 * none of its steps is still running, so their readers reach the end instead
 * of waiting forever. Returns the names it ended, for the caller to wake
 * their readers once its transaction commits.
 *
 * Runs in the transaction of the write that may have been the run's last
 * activity: its terminal event, or the final event of a step still running
 * when the run ended (a `Promise.race` loser, say), which a terminal run
 * still accepts. While such a step runs, its streams stay open, so what it
 * writes before it finishes still lands; the write that settles the last one
 * ends them. A step waits for its writes to land before it writes its result,
 * so nothing it wrote is still on its way. Without `waitForRunningSteps`
 * (a cancellation) they end at once, and a running step's later writes are
 * dropped.
 *
 * Only `getWritable()` streams (see `@workflow/world/run-streams`). A stream
 * that already ended keeps its end marker as its last row, and a write that
 * lands after this one is dropped, as on any ended stream.
 */
export function endSettledRunStreams(
  db: Database,
  runId: string,
  { waitForRunningSteps }: { waitForRunningSteps: boolean }
): string[] {
  const running =
    waitForRunningSteps &&
    db.get<{ one: number }>(
      `SELECT 1 AS one FROM steps
       WHERE run_id = ? AND json_extract(doc, '$.status') = 'running'
       LIMIT 1`,
      runId
    );
  if (running) return [];

  const ended: string[] = [];
  for (const { name, idx, eof, tag } of db.all<{
    name: string;
    idx: number;
    eof: number;
    tag: string | null;
  }>(
    // Each stream's last row: its end marker, if it has one.
    `SELECT c.name, c.idx, c.eof, c.tag FROM stream_chunks c
     WHERE c.run_id = ?
       AND c.idx = (SELECT max(idx) FROM stream_chunks WHERE name = c.name)`,
    runId
  )) {
    if (Number(eof) === 1 || !isRunWritableStream(runId, name)) continue;
    db.run(
      'INSERT INTO stream_chunks (name, idx, run_id, tag, data, eof) VALUES (?, ?, ?, ?, NULL, 1)',
      name,
      Number(idx) + 1,
      runId,
      tag
    );
    ended.push(name);
  }
  return ended;
}
