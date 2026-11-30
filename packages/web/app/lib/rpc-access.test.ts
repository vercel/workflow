import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  rpcAccessError,
  rpcAuditLine,
  type WebAuthContext,
  WRITE_RPC_METHODS,
} from './rpc-access';

const handlersSource = readFileSync(
  join(__dirname, '../routes/api.rpc.tsx'),
  'utf8'
);

const reader: WebAuthContext = { mode: 'oidc', access: 'read', subject: 'u1' };
const writer: WebAuthContext = { ...reader, access: 'write' };

describe('rpcAccessError', () => {
  it('refuses every write method to read access', () => {
    for (const method of WRITE_RPC_METHODS) {
      expect(rpcAccessError(method, reader)).toContain(method);
      expect(rpcAccessError(method, writer)).toBeUndefined();
    }
  });

  it('allows reads to read access, and everything without a decision', () => {
    expect(rpcAccessError('fetchRuns', reader)).toBeUndefined();
    expect(rpcAccessError('getEncryptionKeyForRun', reader)).toBeUndefined();
    expect(rpcAccessError('cancelRun', undefined)).toBeUndefined();
  });

  it('names only methods the RPC route has', () => {
    for (const method of WRITE_RPC_METHODS) {
      expect(handlersSource).toContain(`  ${method}: (`);
    }
  });
});

describe('rpcAuditLine', () => {
  it('attributes authenticated writes', () => {
    expect(
      rpcAuditLine(
        'cancelRun',
        { runId: 'wrun_1' },
        { ...writer, email: 'a@b.c' }
      )
    ).toBe('[workflow-web] a@b.c called cancelRun runId=wrun_1');
    expect(rpcAuditLine('bulkCancelRuns', { runIds: ['a', 'b'] }, writer)).toBe(
      '[workflow-web] u1 called bulkCancelRuns runs=2'
    );
  });

  it('skips reads and unauthenticated modes', () => {
    expect(rpcAuditLine('fetchRuns', {}, writer)).toBeUndefined();
    expect(
      rpcAuditLine('cancelRun', {}, { mode: 'local', access: 'write' })
    ).toBeUndefined();
  });
});
