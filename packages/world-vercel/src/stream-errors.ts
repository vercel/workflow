import { StreamError } from '@workflow/errors';

/**
 * Marks a stream append the backend refused with 409 as fatal, so a step that
 * lets it propagate fails without retries.
 *
 * Every 409 on an append means the stream takes no more chunks: it is closed
 * or closing, or the backend lost the state it needs to order new chunks.
 * None of these clear up, so each step retry would send the same append into
 * the same 409 until the step runs out of attempts. A step that catches the
 * error can still treat the write as dropped and carry on.
 */
export function markStreamUnwritable(error: StreamError): StreamError {
  return Object.assign(error, { fatal: true });
}

/** A 409 an append got over the stream WebSocket, as an HTTP append reports it. */
export function streamUnwritableError(message: string): StreamError {
  return markStreamUnwritable(new StreamError(message, { status: 409 }));
}
