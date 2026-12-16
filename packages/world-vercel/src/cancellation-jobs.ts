import { WorkflowWorldError } from '@workflow/errors';
import {
  CancellationJobIdSchema,
  CancellationJobRequestSchema,
  type CancellationJobSnapshot,
  CancellationJobSnapshotSchema,
  type CancellationJobs,
} from '@workflow/world';
import { getRequestTimeoutMs, instrumentedFetch } from './http-core.js';
import { type APIConfig, getHttpConfig, makeRequest } from './utils.js';

const JOBS_PATH = '/v4/runs/cancel/jobs';
const NDJSON = 'application/x-ndjson';
// Bound an unterminated line, not the number of snapshots or the job size.
const MAX_LINE_LENGTH = 1024 * 1024;

function snapshotFor(jobId: string) {
  return CancellationJobSnapshotSchema.refine((row) => row.jobId === jobId, {
    message: 'Received progress for a different cancellation job',
  });
}

export function createCancellationJobs(config?: APIConfig): CancellationJobs {
  return {
    async start(request) {
      return makeRequest({
        endpoint: JOBS_PATH,
        options: { method: 'POST' },
        data: CancellationJobRequestSchema.parse(request),
        config,
        schema: CancellationJobSnapshotSchema,
      });
    },
    async get(jobId, options) {
      return makeRequest({
        endpoint: `${JOBS_PATH}/${CancellationJobIdSchema.parse(jobId)}`,
        options: { method: 'GET', signal: options?.signal },
        config,
        schema: snapshotFor(jobId),
      });
    },
    async *stream(jobId, { after, signal }) {
      CancellationJobIdSchema.parse(jobId);
      if (!Number.isSafeInteger(after) || after < -1) {
        throw new RangeError('after must be an integer of at least -1');
      }
      signal.throwIfAborted();
      const { baseUrl, headers } = await getHttpConfig(config);
      const url = new URL(`${baseUrl}${JOBS_PATH}/${jobId}/stream`);
      if (after !== -1) url.searchParams.set('after', String(after));
      headers.set('Accept', NDJSON);
      const response = await instrumentedFetch({
        method: 'GET',
        url: url.toString(),
        headers,
        signal,
        // As for live run streams, bound the connect, not the response body.
        dispatcher: config?.dispatcher,
        responseTimeoutMs: getRequestTimeoutMs(),
        timeoutMs: null,
        logLabel: url.pathname,
      });
      if (response.status === 204) return;
      const type = response.headers
        .get('Content-Type')
        ?.split(';')[0]
        .trim()
        .toLowerCase();
      if (!response.body || type !== NDJSON) {
        await response.body?.cancel().catch(() => {});
        throw new WorkflowWorldError(
          `Expected ${NDJSON} for cancellation job ${jobId}`,
          {
            code: 'PARSE_ERROR',
          }
        );
      }
      yield* readSnapshots(response.body, jobId, signal);
    },
  };
}

function checkLineLength(line: string) {
  if (line.length > MAX_LINE_LENGTH) {
    throw new WorkflowWorldError('Cancellation job snapshot is too large', {
      code: 'PARSE_ERROR',
    });
  }
}

/** A dropped connection can split a line, a UTF-8 character, or both. Only
 * complete lines advance the cursor: the next request replays a cut line. */
async function* readSnapshots(
  body: ReadableStream<Uint8Array>,
  jobId: string,
  signal: AbortSignal
): AsyncGenerator<CancellationJobSnapshot> {
  const schema = snapshotFor(jobId);
  function parse(line: string, atEOF = false) {
    checkLineLength(line);
    try {
      return schema.parse(JSON.parse(line));
    } catch (cause) {
      // A complete line is authoritative. Only an unterminated JSON prefix
      // at EOF is a transport failure, not a malformed server response.
      const cut = atEOF && cause instanceof SyntaxError;
      throw new WorkflowWorldError(
        `${cut ? 'Incomplete' : 'Invalid'} cancellation job snapshot for ${jobId}`,
        { code: cut ? 'TRANSPORT' : 'SCHEMA_VALIDATION', cause }
      );
    }
  }
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const abort = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  let pending = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read().catch((cause) => {
        signal.throwIfAborted();
        throw new WorkflowWorldError(
          `Interrupted cancellation job stream for ${jobId}`,
          {
            code: 'TRANSPORT',
            cause,
          }
        );
      });
      signal.throwIfAborted();
      if (done) {
        if (pending.trim()) yield parse(pending + decoder.decode(), true);
        return;
      }
      const lines = (pending + decoder.decode(value, { stream: true })).split(
        '\n'
      );
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) yield parse(line);
      }
      checkLineLength(pending);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
