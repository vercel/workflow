import { WorkflowWorldError } from '@workflow/errors';
import type { SnapshotMetadata, Storage } from '@workflow/world';
import {
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
} from '@workflow/world';
import { request as undiciRequest } from 'undici';
import { getDispatcher } from './http-client.js';
import { getRequestTimeoutMs, HTTP_DEBUG_ENABLED } from './http-core.js';
import {
  isDeadlineError,
  withBodyIdleDeadline,
  withDeadline,
} from './response-deadline.js';
import { injectTraceContextIntoHeaders } from './telemetry.js';
import { type APIConfig, getHttpConfig } from './utils.js';

/**
 * Convert a Web `Headers` object into a plain record for undici's
 * lower-level `request()` API. Headers in undici-request take
 * `Record<string, string | string[]>`, not the Headers object.
 */
function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of headers) {
    record[key] = value;
  }
  return record;
}

/**
 * Per-operation diagnostic (wire bytes + HTTP cost, grep-able by runId
 * alongside @workflow/core's QUICKJS_VM diagnostics). Runs on every
 * suspension/resume, so it is gated behind the package's HTTP debug
 * flag like every other request log in this package.
 */
function snapshotDiag(fields: Record<string, unknown>): void {
  if (!HTTP_DEBUG_ENABLED) return;
  console.debug('[workflow:world-vercel:http] WORLD_SNAPSHOT_DIAG', fields);
}

/**
 * Largest snapshot envelope the backend accepts (it rejects larger
 * bodies with a 400 and stores nothing). Checked before the upload so an
 * oversized heap fails fast with a clear error instead of first sending
 * tens of MB over the wire. The core treats a failed save as a skipped
 * snapshot, so the run keeps making progress via full replay.
 */
export const MAX_SNAPSHOT_ENVELOPE_BYTES = 64 * 1024 * 1024;

/**
 * How long a snapshot save or load may wait for its response, in ms: twice
 * the request timeout (`WORKFLOW_REQUEST_TIMEOUT_MS`, so 120s by default). A
 * save's wait covers uploading an envelope of up to
 * {@link MAX_SNAPSHOT_ENVELOPE_BYTES}, and both run under the shared
 * RetryAgent, which re-sends them after a 5xx or a network failure, so they
 * get more room than a small request.
 */
export const getSnapshotTransferTimeoutMs = (): number =>
  2 * getRequestTimeoutMs();

/**
 * One snapshot request with every wait bounded by a timer that ends the wait
 * itself. These requests go around `makeRequest` and `instrumentedFetch`, and
 * used to carry no deadline at all beyond undici's on-socket timers, which
 * never start for a request that is still waiting for a connection: a held
 * snapshot request then held the invocation until the platform killed it.
 *
 * `wait` races one phase (the response, or a body read) against `timeoutMs`.
 * At the deadline the request is also aborted through `signal`, but the wait
 * ends whether or not the abort does anything, and rejects with a retryable
 * `TIMEOUT` error naming the operation.
 */
function boundedSnapshotRequest(label: string, url: string) {
  const abort = new AbortController();
  const startedAt = Date.now();
  const timeoutError = (cause: unknown) =>
    new WorkflowWorldError(
      `${label} timed out after ${Date.now() - startedAt}ms`,
      { url, code: 'TIMEOUT', cause }
    );
  return {
    signal: abort.signal,
    timeoutError,
    async wait<T>(
      phase: string,
      timeoutMs: number,
      pending: PromiseLike<T>,
      onLate?: (value: T) => void
    ): Promise<T> {
      try {
        return await withDeadline(
          pending,
          timeoutMs,
          `${label}: no ${phase} within the ${timeoutMs}ms deadline`,
          { onExpire: (expired) => abort.abort(expired), onLate }
        );
      } catch (error) {
        // An abort that did end the request rejects it with whatever the
        // transport makes of the reason; it is the same timeout either way.
        throw isDeadlineError(error) || abort.signal.aborted
          ? timeoutError(error)
          : error;
      }
    },
  };
}

/** Releases a fetch response that arrived after its wait had ended. */
const cancelLateResponse = (late: Response) => {
  void late.body?.cancel().catch(() => undefined);
};

/**
 * Create snapshot storage backed by the world-vercel backend API.
 *
 * Compression and encryption are handled by `@workflow/core`'s
 * snapshot entrypoint (`compress(snapshot) → encrypt → save`). This
 * world layer transports the bytes opaquely — it does not compress
 * (encryption produces ciphertext that doesn't compress) and it does
 * not encrypt.
 *
 * The request/response body is a snapshot ENVELOPE (metadata + bytes in
 * one blob; see `encodeSnapshotEnvelope`): the backend stores
 * it opaquely, so the FULL metadata object round-trips losslessly
 * without any server-side schema involvement, and the metadata/bytes
 * pairing is atomic by construction. The `X-Snapshot-*` headers on save
 * are denormalized copies for server-side observability only — loads
 * decode the envelope and never trust headers (fabricating metadata
 * from missing headers is exactly the silent-wrong-answer direction:
 * an invented null cursor means "replay from the beginning").
 *
 * Snapshot endpoints use raw binary transfer:
 *   - PUT  /v2/runs/:runId/snapshot — envelope body
 *   - GET  /v2/runs/:runId/snapshot — envelope response
 *   - DELETE /v2/runs/:runId/snapshot — no body; 404 is success
 */
export function createSnapshotsStorage(
  config?: APIConfig
): NonNullable<Storage['experimental_snapshots']> {
  return {
    async save(
      runId: string,
      data: Uint8Array,
      metadata: SnapshotMetadata
    ): Promise<void> {
      const t0 = performance.now();
      const { baseUrl, headers } = await getHttpConfig(config);
      const url = `${baseUrl}/v2/runs/${encodeURIComponent(runId)}/snapshot`;

      const envelope = encodeSnapshotEnvelope(metadata, data);
      if (envelope.byteLength > MAX_SNAPSHOT_ENVELOPE_BYTES) {
        snapshotDiag({
          op: 'save',
          runId,
          outcome: 'too_large',
          wireBytes: envelope.byteLength,
        });
        throw new WorkflowWorldError(
          `Snapshot for run ${runId} is ${envelope.byteLength} bytes, over the ${MAX_SNAPSHOT_ENVELOPE_BYTES}-byte limit; not uploading`,
          { url }
        );
      }

      headers.set('Content-Type', 'application/octet-stream');
      // Observability-only denormalized copies (see module docstring).
      headers.set('X-Snapshot-Events-Cursor', metadata.eventsCursor ?? '');
      headers.set('X-Snapshot-Created-At', metadata.createdAt.toISOString());
      // Size tracking: whether the body was compressed against the
      // deployment's baseline heap (which changes what its size means),
      // and the VM's live heap, which unlike the heap image can shrink.
      headers.set(
        'X-Snapshot-Dictionary',
        metadata.baselineDigest !== undefined ? 'baseline' : 'none'
      );
      if (metadata.heapBytes !== undefined) {
        headers.set('X-Snapshot-Heap-Bytes', String(metadata.heapBytes));
      }
      // Size tracking: the uncompressed heap (what the runtime's size
      // ceiling applies to) and the log length it covers. The body size
      // alone can't tell a growing run from a compressible one.
      if (metadata.plaintextBytes !== undefined) {
        headers.set(
          'X-Snapshot-Plaintext-Bytes',
          String(metadata.plaintextBytes)
        );
      }
      if (metadata.eventCount !== undefined) {
        headers.set('X-Snapshot-Event-Count', String(metadata.eventCount));
      }
      // Explicit W3C trace-context injection: this path routes around
      // `makeRequest` (raw undici for Buffer-body retry correctness), so
      // ambient auto-instrumentation does not reliably hook it. Required
      // for backend spans to join the caller's trace — see
      // telemetry.ts and trace-propagation.test.ts.
      await injectTraceContextIntoHeaders(headers);

      // Use undici.request() rather than the global fetch() because
      // fetch() + RetryAgent is broken for Buffer/Uint8Array bodies:
      // fetch wraps the body in a one-shot ReadableStream (per the
      // WHATWG fetch spec), so when the RetryAgent retries (on 5xx or
      // network errors), the second attempt sends 0 bytes and undici
      // throws `UND_ERR_REQ_CONTENT_LENGTH_MISMATCH`. The lower-level
      // `request()` API hands the Buffer to the connection layer
      // directly, which can be replayed on retry.
      //
      // Upstream context: nodejs/undici#3288 (filed May 2024) reported
      // this exact failure. The "fix" in nodejs/undici#3294 made
      // RetryAgent skip stateful bodies rather than rewind them, and
      // the maintainers explicitly recommended switching to
      // `undici.request()` for any retried request with a body. Don't
      // simplify this back to `fetch()` without first verifying that
      // upstream now copies Buffers across retries.
      //
      // Snapshot bodies are 5-15 MB so the bug fires constantly under
      // network turbulence; a single failed save poisons the run
      // (handler returns 500 -> queue retries handler -> save fails
      // again -> 5xx loop until the run TTL).
      const putStart = performance.now();
      const bounded = boundedSnapshotRequest(
        `PUT /v2/runs/${runId}/snapshot`,
        url
      );
      const response = await bounded.wait(
        'response',
        getSnapshotTransferTimeoutMs(),
        undiciRequest(url, {
          method: 'PUT',
          body: envelope,
          headers: headersToRecord(headers),
          dispatcher: getDispatcher(config) as never,
          signal: bounded.signal,
        }),
        (late) => {
          late.body.destroy();
        }
      );
      const putDurationMs = Math.round(performance.now() - putStart);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const text = await bounded
          .wait('response body', getRequestTimeoutMs(), response.body.text())
          .catch(() => '');
        throw new WorkflowWorldError(
          `PUT /v2/runs/${runId}/snapshot -> HTTP ${response.statusCode}: ${text}`,
          { url, status: response.statusCode }
        );
      }

      // Consume the response body to release the connection
      await bounded.wait(
        'response body',
        getRequestTimeoutMs(),
        response.body.text()
      );

      snapshotDiag({
        op: 'save',
        runId,
        // Bytes received from the core — already compressed and
        // encrypted upstream. The world transports them opaquely
        // (envelope framing adds the metadata header).
        wireBytes: envelope.byteLength,
        putDurationMs,
        totalDurationMs: Math.round(performance.now() - t0),
      });
    },

    async load(
      runId: string
    ): Promise<{ data: Uint8Array; metadata: SnapshotMetadata } | null> {
      const t0 = performance.now();
      const { baseUrl, headers } = await getHttpConfig(config);
      const url = `${baseUrl}/v2/runs/${encodeURIComponent(runId)}/snapshot`;

      headers.set('Accept', 'application/octet-stream');
      await injectTraceContextIntoHeaders(headers);

      const getStart = performance.now();
      const bounded = boundedSnapshotRequest(
        `GET /v2/runs/${runId}/snapshot`,
        url
      );
      const response = await bounded.wait(
        'response',
        getSnapshotTransferTimeoutMs(),
        fetch(url, {
          method: 'GET',
          headers,
          signal: bounded.signal,
          // A 3xx here is a misdirected request, not a hop to take: following it
          // would re-send `x-vercel-trusted-oidc-idp-token` to whatever host the
          // `Location` names, since fetch only strips `Authorization` across
          // origins.
          redirect: 'manual',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- undici dispatcher
          dispatcher: getDispatcher(config),
        } as any),
        cancelLateResponse
      );
      const getDurationMs = Math.round(performance.now() - getStart);

      if (response.status === 404) {
        // Consume the response body to release the connection
        await bounded
          .wait('response body', getRequestTimeoutMs(), response.text())
          .catch(() => {});
        snapshotDiag({
          op: 'load',
          runId,
          outcome: 'not_found',
          getDurationMs,
          totalDurationMs: Math.round(performance.now() - t0),
        });
        return null;
      }

      if (!response.ok) {
        const text = await bounded
          .wait('response body', getRequestTimeoutMs(), response.text())
          .catch(() => '');
        throw new WorkflowWorldError(
          `GET /v2/runs/${runId}/snapshot -> HTTP ${response.status}: ${text}`,
          { url, status: response.status }
        );
      }

      // The envelope can be tens of MB, so its read is bounded by silence
      // between chunks, not as a whole: a download that keeps arriving is
      // never cut off, and one that stalls ends at the deadline even if the
      // stream cannot be cancelled.
      const buffer = await withBodyIdleDeadline(
        response,
        getRequestTimeoutMs(),
        bounded.timeoutError
      ).arrayBuffer();
      const envelope = new Uint8Array(buffer);

      // Decode the envelope — the ONLY source of metadata. A body that
      // does not decode (pre-envelope write, truncation, schema-invalid
      // metadata) is a clean miss: the caller falls back to full
      // replay. Never fabricate metadata from headers or wall time.
      const decoded = decodeSnapshotEnvelope(envelope);

      snapshotDiag({
        op: 'load',
        runId,
        outcome: decoded ? 'ok' : 'undecodable_envelope',
        wireBytes: envelope.byteLength,
        getDurationMs,
        totalDurationMs: Math.round(performance.now() - t0),
      });

      return decoded;
    },

    async delete(runId: string): Promise<void> {
      const { baseUrl, headers } = await getHttpConfig(config);
      const url = `${baseUrl}/v2/runs/${encodeURIComponent(runId)}/snapshot`;
      await injectTraceContextIntoHeaders(headers);

      const bounded = boundedSnapshotRequest(
        `DELETE /v2/runs/${runId}/snapshot`,
        url
      );
      const response = await bounded.wait(
        'response',
        getRequestTimeoutMs(),
        fetch(url, {
          method: 'DELETE',
          headers,
          signal: bounded.signal,
          redirect: 'manual',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- undici dispatcher
          dispatcher: getDispatcher(config),
        } as any),
        cancelLateResponse
      );

      // 404 is success: delete is idempotent by interface contract —
      // terminal-state cleanup retries, runs twice, and runs for runs
      // that never snapshotted (matching local's `force: true` and
      // postgres's plain DELETE).
      if (!response.ok && response.status !== 404) {
        const text = await bounded
          .wait('response body', getRequestTimeoutMs(), response.text())
          .catch(() => '');
        throw new WorkflowWorldError(
          `DELETE /v2/runs/${runId}/snapshot -> HTTP ${response.status}: ${text}`,
          { url, status: response.status }
        );
      }

      // Consume the response body to release the connection
      await bounded.wait(
        'response body',
        getRequestTimeoutMs(),
        response.text()
      );
    },
  };
}
