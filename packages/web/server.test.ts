// @vitest-environment node
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBasename } from './server.js';

describe('parseBasename', () => {
  it.each([
    [undefined, ''],
    ['', ''],
    ['/', ''],
    ['/workflows', '/workflows'],
    ['/workflows/', '/workflows'],
    ['/ops/workflows', '/ops/workflows'],
  ])('%s -> %s', (input, expected) => {
    expect(parseBasename(input)).toBe(expected);
  });

  it.each([
    'workflows',
    '//evil.example.com',
    '/a/../b',
    '/a b',
    '/a?b',
  ])('refuses %s', (input) => {
    expect(() => parseBasename(input)).toThrow(/basename/);
  });
});

describe('direct invocation through a symlink', () => {
  it('starts server.js when invoked through a symlinked directory (as under pnpm)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'workflow-web-symlink-'));
    const pkgDir = path.dirname(fileURLToPath(import.meta.url));
    const linkDir = path.join(dir, 'web-link');
    symlinkSync(pkgDir, linkDir, 'junction');
    try {
      // Trigger fast fail-closed config validation so we prove startServer()
      // actually ran without needing to bind a port.
      const result = spawnSync(
        process.execPath,
        [path.join(linkDir, 'server.js')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            WORKFLOW_WEB_AUTH: '',
            WORKFLOW_WEB_AUTH_ISSUER: 'https://issuer.example.com',
          },
        }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/WORKFLOW_WEB_AUTH_ISSUER/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('production server listener', () => {
  const pkgDir = path.dirname(fileURLToPath(import.meta.url));
  let fixture: string;

  beforeAll(async () => {
    fixture = await mkdtemp(path.join(tmpdir(), 'workflow-web-listener-'));
    await mkdir(path.join(fixture, 'build/server'), { recursive: true });
    await mkdir(path.join(fixture, 'node_modules'));
    // Link each dependency the copied files import to its real directory. On
    // Windows CI, packages were not found through a junction to the whole
    // `node_modules`.
    for (const name of ['srvx', 'jose']) {
      symlinkSync(
        realpathSync(path.join(pkgDir, 'node_modules', name)),
        path.join(fixture, 'node_modules', name),
        'junction'
      );
    }
    await writeFile(path.join(fixture, 'package.json'), '{"type":"module"}');
    // Exercise the actual HTTP listener without building the UI.
    await writeFile(
      path.join(fixture, 'build/server/index.js'),
      'export const createFetchHandler = () => () => new Response("fixture");'
    );
    for (const file of ['server.js', 'static.js', 'host-guard.js', 'auth.js']) {
      await copyFile(path.join(pkgDir, file), path.join(fixture, file));
    }
    await writeFile(
      path.join(fixture, 'probe.mjs'),
      `import { startServer } from './server.js';
const server = await startServer();
try {
  console.log(JSON.stringify(server.node.server.address()));
} finally {
  await server.close();
}`
    );
  });

  afterAll(async () => {
    if (fixture) await rm(fixture, { recursive: true, force: true });
  });

  const allInterfaces = /^(::|0\.0\.0\.0)$/;

  it.each<[Record<string, string>, string | RegExp]>([
    [{}, '127.0.0.1'],
    [{ HOST: '' }, '127.0.0.1'],
    [{ HOST: '0.0.0.0' }, '0.0.0.0'],
    [{ WORKFLOW_WEB_AUTH: 'none' }, allInterfaces],
    [{ WORKFLOW_WEB_AUTH: 'none', HOST: '127.0.0.1' }, '127.0.0.1'],
  ])('binds with %j', async (vars, address) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: '0' };
    for (const key of Object.keys(env)) {
      if (key === 'HOST' || key.startsWith('WORKFLOW_WEB_')) delete env[key];
    }
    Object.assign(env, vars);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [path.join(fixture, 'probe.mjs')],
      { env, timeout: 10_000 }
    );
    const listener = JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null');
    if (typeof address === 'string') {
      expect(listener.address).toBe(address);
    } else {
      expect(listener.address).toMatch(address);
    }
    expect(listener.port).toBeGreaterThan(0);
  });
});
