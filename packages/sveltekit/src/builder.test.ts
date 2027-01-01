import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SvelteKitBuilder } from './builder.js';

class TestBuilder extends SvelteKitBuilder {
  get prebuilds() {
    return this.prebuildsFlowAssets;
  }
  get externalPackages() {
    return this.config.externalPackages;
  }
}

const DEFAULT_EXTERNALS = [
  '$env/*',
  '$lib',
  '$lib/*',
  '$app/*',
  '#lib',
  '#lib/*',
];

let workingDir: string;

function expectDefaultExternals(builder: TestBuilder) {
  expect(builder.externalPackages).toEqual(
    expect.arrayContaining(DEFAULT_EXTERNALS)
  );
  expect(builder.externalPackages).toHaveLength(DEFAULT_EXTERNALS.length);
}

async function writePackageJson(contents: string) {
  await writeFile(join(workingDir, 'package.json'), contents);
}

beforeEach(async () => {
  workingDir = await mkdtemp(join(tmpdir(), 'workflow-sveltekit-builder-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(workingDir, { force: true, recursive: true });
});

describe('SvelteKitBuilder', () => {
  it.each([
    'build',
    'preview',
    'dev',
  ])('checks the Vite command, not --outDir, for %s', (command) => {
    vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', '1');
    const argv = process.argv;
    try {
      process.argv = ['node', 'vite', command, '--outDir', 'build'];
      expect(new TestBuilder({ workingDir }).prebuilds).toBe(
        command === 'build'
      );
    } finally {
      process.argv = argv;
    }
  });
  it('requests a dedicated non-ISR function for the flow route only', async () => {
    const builder = new TestBuilder({ workingDir, routesDir: workingDir });
    const dir = join(workingDir, '.well-known/workflow/v1');
    const flow = join(dir, 'flow/+server.js');
    const webhook = join(dir, 'webhook/[token]/+server.js');
    Object.assign(builder, {
      async createCombinedBundle() {
        await writeFile(
          flow,
          'export const POST = workflowEntrypoint(workflowCode);'
        );
        return { manifest: {} };
      },
      async createWebhookBundle() {
        await mkdir(dirname(webhook), { recursive: true });
        await writeFile(webhook, 'export const GET = handler;');
      },
      createManifest: vi.fn(),
    });
    await builder.build();
    expect(await readFile(flow, 'utf8')).toContain(
      'export const config = { split: true, isr: false }'
    );
    expect(await readFile(webhook, 'utf8')).not.toContain('split: true');
  });

  it('leaves $lib, $app and $env to Vite', () => {
    const builder = new TestBuilder({ workingDir });

    expect(builder.externalPackages).toEqual(
      expect.arrayContaining(['$env/*', '$lib', '$lib/*', '$app/*'])
    );
  });

  it('leaves #lib subpath imports to Vite like $lib', () => {
    const builder = new TestBuilder({ workingDir });

    expect(builder.externalPackages).toEqual(
      expect.arrayContaining(['#lib', '#lib/*'])
    );
  });

  it("leaves every key of the app's package.json imports to Vite", async () => {
    await writePackageJson(
      JSON.stringify({
        imports: { '#db': './src/db.ts', '#lib/*': './src/lib/*' },
      })
    );

    const builder = new TestBuilder({ workingDir });

    expect(builder.externalPackages).toEqual(
      expect.arrayContaining([...DEFAULT_EXTERNALS, '#db'])
    );
    expect(builder.externalPackages).toHaveLength(DEFAULT_EXTERNALS.length + 1);
  });

  it('keeps the defaults without a package.json', () => {
    expectDefaultExternals(new TestBuilder({ workingDir }));
  });

  it('keeps the defaults when package.json has no imports field', async () => {
    await writePackageJson('{}');

    expectDefaultExternals(new TestBuilder({ workingDir }));
  });

  it('keeps the defaults when package.json is not valid JSON', async () => {
    await writePackageJson('not json');

    expectDefaultExternals(new TestBuilder({ workingDir }));
  });

  it('keeps the defaults when imports is not an object', async () => {
    await writePackageJson(JSON.stringify({ imports: ['#x'] }));

    expectDefaultExternals(new TestBuilder({ workingDir }));
  });

  it('ignores imports keys that do not start with #', async () => {
    await writePackageJson(
      JSON.stringify({ imports: { 'lib/*': './src/lib/*' } })
    );

    expectDefaultExternals(new TestBuilder({ workingDir }));
  });

  it('ignores imports keys with more than one wildcard', async () => {
    // esbuild rejects such external patterns and Node ignores such keys.
    await writePackageJson(
      JSON.stringify({ imports: { '#lib/*/x/*': './src/lib/*/x/*' } })
    );

    expectDefaultExternals(new TestBuilder({ workingDir }));
  });
});
