import { encode } from 'cbor-x';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRuns } from './rpc-client';

describe('rpc-client error handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts structured error messages from CBOR error responses', async () => {
    const body = new Uint8Array(
      encode({
        success: false,
        error: {
          message: 'Read-only access: cancelRun is not allowed.',
          layer: 'server',
        },
      })
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body, {
            status: 403,
            statusText: 'Forbidden',
            headers: { 'content-type': 'application/cbor' },
          })
      )
    );

    await expect(fetchRuns({}, {})).rejects.toThrow(
      'Read-only access: cancelRun is not allowed.'
    );
  });

  it('surfaces plain-text auth errors instead of throwing a CBOR decode error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('Unauthorized: sign in again\n', {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
      )
    );

    await expect(fetchRuns({}, {})).rejects.toThrow(
      'Unauthorized: sign in again'
    );
  });

  it('falls back to HTTP status when a CBOR error body is malformed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('not cbor', {
            status: 500,
            statusText: 'Internal Server Error',
            headers: { 'content-type': 'application/cbor' },
          })
      )
    );

    await expect(fetchRuns({}, {})).rejects.toThrow(
      'RPC call fetchRuns failed: 500 Internal Server Error'
    );
  });
});
