import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock getHttpConfig to return a localhost URL pointing at the test server.
// Set per-test via setBaseUrl().
let baseUrl = 'http://127.0.0.1:0';
vi.mock('./utils.js', () => ({
  getHttpConfig: vi.fn(() =>
    Promise.resolve({
      baseUrl,
      headers: new Headers(),
      usingProxy: false,
    })
  ),
}));

// Bypass the OIDC token fetch in getHttpConfig — handled by the mock above.

import {
  createSnapshotsStorage,
  MAX_SNAPSHOT_ENVELOPE_BYTES,
} from './snapshots.js';

interface RequestRecord {
  method: string;
  path: string;
  contentLength?: string;
  bodyBytes: number;
  bodyError?: string;
}

/**
 * HTTP test server with programmable response handlers.
 *
 * Each test installs a handler via `server.handle = (req, res, attempt) => …`.
 * The server tracks per-request body sizes and content-length so tests can
 * assert that the FULL body was received on every attempt (not 0 bytes,
 * which is the symptom of the undici fetch+RetryAgent+Buffer-body bug).
 */
class TestServer {
  server!: Server;
  url = '';
  records: RequestRecord[] = [];
  handle:
    | ((
        req: import('node:http').IncomingMessage,
        res: import('node:http').ServerResponse,
        attempt: number
      ) => void)
    | undefined;

  async start(): Promise<void> {
    this.records = [];
    this.server = createServer((req, res) => {
      const cl = req.headers['content-length'] as string | undefined;
      let bodyBytes = 0;
      const record: RequestRecord = {
        method: req.method ?? '?',
        path: req.url ?? '?',
        contentLength: cl,
        bodyBytes: 0,
      };
      req.on('data', (chunk) => {
        bodyBytes += chunk.length;
      });
      req.on('end', () => {
        record.bodyBytes = bodyBytes;
        this.records.push(record);
        const attempt = this.records.length;
        if (this.handle) {
          this.handle(req, res, attempt);
        } else {
          res.writeHead(200);
          res.end('ok');
        }
      });
      req.on('error', (err) => {
        record.bodyError = err.message;
        record.bodyBytes = bodyBytes;
        this.records.push(record);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
      });
    }
  }
}

describe('snapshots storage', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = new TestServer();
    await server.start();
    baseUrl = server.url;
  });

  afterEach(async () => {
    await server.stop();
  });

  describe('save', () => {
    it('sends a single PUT with the full body when the server responds 200', async () => {
      server.handle = (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      };
      const storage = createSnapshotsStorage();
      const data = new Uint8Array(1024).fill(7);
      await storage.save('wrun_test', data, {
        eventsCursor: 'eid:test',
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
      });

      expect(server.records).toHaveLength(1);
      const r = server.records[0]!;
      expect(r.method).toBe('PUT');
      expect(r.path).toBe('/v2/runs/wrun_test/snapshot');
      expect(r.bodyBytes).toBeGreaterThan(0);
      expect(r.bodyBytes).toBe(Number(r.contentLength));
    });

    it('reports both heap sizes, the dictionary and event count as headers', async () => {
      const seen: Record<string, string | string[] | undefined>[] = [];
      server.handle = (req, res) => {
        seen.push(req.headers);
        res.writeHead(200);
        res.end('ok');
      };
      const storage = createSnapshotsStorage();
      await storage.save('wrun_test', new Uint8Array(1024), {
        eventsCursor: 'eid:test',
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
        heapBytes: 2_488_320,
        baselineDigest: 'a'.repeat(64),
        plaintextBytes: 7_012_564,
        eventCount: 2001,
      });
      await storage.save('wrun_test', new Uint8Array(1024), {
        eventsCursor: 'eid:test',
        createdAt: new Date('2024-01-01T00:00:00.000Z'),
      });

      expect(seen[0]?.['x-snapshot-heap-bytes']).toBe('2488320');
      expect(seen[0]?.['x-snapshot-dictionary']).toBe('baseline');
      expect(seen[1]?.['x-snapshot-heap-bytes']).toBeUndefined();
      expect(seen[1]?.['x-snapshot-dictionary']).toBe('none');
      expect(seen[0]?.['x-snapshot-plaintext-bytes']).toBe('7012564');
      expect(seen[0]?.['x-snapshot-event-count']).toBe('2001');
      // Absent rather than fabricated when the runtime didn't say.
      expect(seen[1]?.['x-snapshot-plaintext-bytes']).toBeUndefined();
      expect(seen[1]?.['x-snapshot-event-count']).toBeUndefined();
    });

    it('retries on transient 503 and sends the full body on every attempt (regression: undici fetch+RetryAgent loses Buffer body on retry)', async () => {
      // First attempt: 503 (transient). Second: 200.
      // The undici fetch() + RetryAgent combo wraps Buffer bodies in a
      // one-shot ReadableStream, so the second attempt sends 0 bytes
      // and triggers UND_ERR_REQ_CONTENT_LENGTH_MISMATCH. Switching
      // the snapshot save path to undici.request() preserves the body
      // across retries.
      server.handle = (_req, res, attempt) => {
        if (attempt === 1) {
          res.writeHead(503);
          res.end('try again');
        } else {
          res.writeHead(200);
          res.end('ok');
        }
      };

      const storage = createSnapshotsStorage();
      const data = new Uint8Array(64 * 1024).fill(42);
      await storage.save('wrun_retry', data, {
        eventsCursor: null,
        createdAt: new Date('2024-01-02T00:00:00.000Z'),
      });

      expect(server.records).toHaveLength(2);
      // BOTH attempts must include the full body. If the body were lost
      // on retry, attempt 2 would have bodyBytes === 0 and the request
      // would fail with UND_ERR_REQ_CONTENT_LENGTH_MISMATCH before
      // reaching the server at all.
      for (const r of server.records) {
        expect(r.method).toBe('PUT');
        expect(r.bodyBytes).toBeGreaterThan(0);
        expect(r.bodyBytes).toBe(Number(r.contentLength));
      }
    });

    it('rejects an envelope over the server limit without uploading it', async () => {
      const storage = createSnapshotsStorage();
      const data = new Uint8Array(MAX_SNAPSHOT_ENVELOPE_BYTES + 1);
      await expect(
        storage.save('wrun_too_large', data, {
          eventsCursor: 'eid:test',
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
        })
      ).rejects.toThrow(/over the \d+-byte limit/);
      expect(server.records).toHaveLength(0);
    });

    it('throws WorkflowWorldError when the server returns 4xx', async () => {
      server.handle = (_req, res) => {
        res.writeHead(400);
        res.end('bad request');
      };
      const storage = createSnapshotsStorage();
      const data = new Uint8Array(16);
      await expect(
        storage.save('wrun_bad', data, {
          eventsCursor: null,
          createdAt: new Date(),
        })
      ).rejects.toThrow(/HTTP 400/);
    });
  });

  describe('load', () => {
    it('round-trips the FULL metadata through the envelope body (no header fabrication)', async () => {
      const { encodeSnapshotEnvelope } = await import('@workflow/world');
      const stored = encodeSnapshotEnvelope(
        {
          eventsCursor: 'evnt_cursor_1',
          createdAt: new Date('2025-06-01T12:00:00.000Z'),
        },
        new Uint8Array([1, 2, 3, 4])
      );
      server.handle = (_req, res) => {
        // Deliberately NO X-Snapshot-* headers: metadata must come from
        // the envelope, never be invented from headers/wall time.
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(stored));
      };
      const storage = createSnapshotsStorage();
      const loaded = await storage.load('wrun_env');
      expect(loaded).not.toBeNull();
      expect(loaded!.metadata.eventsCursor).toBe('evnt_cursor_1');
      expect(loaded!.metadata.createdAt).toEqual(
        new Date('2025-06-01T12:00:00.000Z')
      );
      expect(Array.from(loaded!.data)).toEqual([1, 2, 3, 4]);
    });

    it('treats an undecodable body as a miss instead of fabricating metadata', async () => {
      server.handle = (_req, res) => {
        // A body that predates the envelope format (or got truncated).
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          // Even with plausible-looking headers present, the load must
          // NOT synthesize metadata from them.
          'X-Snapshot-Events-Cursor': 'evnt_header_only',
          'X-Snapshot-Created-At': new Date().toISOString(),
        });
        res.end(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      };
      const storage = createSnapshotsStorage();
      await expect(storage.load('wrun_legacy')).resolves.toBeNull();
    });
  });

  describe('delete', () => {
    it('treats 404 as success (idempotent terminal-state cleanup)', async () => {
      server.handle = (_req, res) => {
        res.writeHead(404);
        res.end('not found');
      };
      const storage = createSnapshotsStorage();
      await expect(storage.delete('wrun_never_snapshotted')).resolves.toBe(
        undefined
      );
    });

    it('still throws on non-retryable server errors', async () => {
      // 403 rather than 500: the shared dispatcher's RetryAgent retries
      // 5xx (with backoff), which is orthogonal to what this asserts.
      server.handle = (_req, res) => {
        res.writeHead(403);
        res.end('forbidden');
      };
      const storage = createSnapshotsStorage();
      await expect(storage.delete('wrun_err')).rejects.toThrow(/HTTP 403/);
    });
  });
});
