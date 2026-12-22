import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readQuickJSAssets } from '@workflow/core/runtime/quickjs-assets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseBuilder, type DiscoveredEntries } from './base-builder.js';
import { FLOW_ASSETS_DIR } from './constants.js';
import type { StandaloneConfig } from './types.js';

/**
 * Opted-in builds put the header in the flow route and ship the heap
 * as a separate file that the route's asset loader reads.
 */

class TestBuilder extends BaseBuilder {
  async build(): Promise<void> {}

  createWorkflowBundle(
    inputFile: string,
    outfile: string,
    discoveredEntries: DiscoveredEntries
  ) {
    return this.createWorkflowsBundle({
      inputFiles: [inputFile],
      outfile,
      bundleFinalOutput: false,
      discoveredEntries,
    });
  }
}

const ASSET = 'quickjs-baseline.bin';

describe('prebuilt QuickJS baseline', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const outputDirs: string[] = [];

  beforeEach(() => {
    vi.stubEnv('WORKFLOW_VM', undefined);
    vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', undefined);
  });

  afterEach(() => {
    for (const outputDir of outputDirs) {
      rmSync(outputDir, { recursive: true, force: true });
    }
    outputDirs.length = 0;
    vi.unstubAllEnvs();
  });

  async function buildRoute(
    source = 'export async function wf() { "use workflow"; return 1; }\n',
    options: { watch?: boolean } = {}
  ) {
    const outputDir = mkdtempSync(join(import.meta.dirname, '.qjs-baseline-'));
    outputDirs.push(outputDir);
    const inputFile = join(outputDir, 'workflow.ts');
    writeFileSync(inputFile, source);
    const config: StandaloneConfig = {
      buildTarget: 'standalone',
      workingDir: outputDir,
      projectRoot: repoRoot,
      moduleSpecifierRoot: repoRoot,
      dirs: ['.'],
      stepsBundlePath: join(outputDir, 'steps.js'),
      workflowsBundlePath: join(outputDir, 'flow', 'workflow.mjs'),
      webhookBundlePath: join(outputDir, 'webhook.js'),
      sourcemap: false,
      watch: options.watch,
      suppressCreateWorkflowsBundleLogs: true,
      suppressCreateWorkflowsBundleWarnings: true,
    };
    const result = await new TestBuilder(config).createWorkflowBundle(
      inputFile,
      config.workflowsBundlePath,
      {
        discoveredSteps: new Set(),
        discoveredWorkflows: new Set([inputFile]),
        discoveredSerdeFiles: new Set(),
      }
    );
    await result.interimBundleCtx?.dispose();
    const routePath = config.workflowsBundlePath;
    return {
      routePath,
      route: readFileSync(routePath, 'utf8'),
      interimBundleText: result.interimBundleText as string,
      assetPath: join(dirname(routePath), FLOW_ASSETS_DIR, ASSET),
    };
  }

  function constant(route: string, name: string): string | undefined {
    return route.match(new RegExp(`^const ${name} = (.*);$`, 'm'))?.[1];
  }

  it.each([
    [undefined, undefined],
    ['node', undefined],
    ['quickjs', '0'],
    ['quickjs', 'false'],
  ])('skips the baseline for VM=%s and override=%s', async (vm, override) => {
    vi.stubEnv('WORKFLOW_VM', vm);
    vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', override);
    const { route, assetPath } = await buildRoute();
    expect(route).not.toContain('workflowQuickJSBaseline');
    expect(route).toContain('loadAsset: workflowLoadAsset');
    expect(existsSync(assetPath)).toBe(false);
  });

  it('reads assets from the function root when Bun bytecode retains the build URL', async () => {
    const { route, routePath } = await buildRoute();
    const cwd = dirname(routePath);
    const buildUrl = pathToFileURL(join(cwd, 'removed', 'index.js')).href;
    const loader = constant(route, 'workflowLoadAsset')?.replace(
      'import.meta.url',
      JSON.stringify(buildUrl)
    );
    // Run in a separate cwd without requiring Bun on the test machine.
    const probe = `
      import assert from 'node:assert/strict';
      const load = ${loader};
      await assert.rejects(load('encoding.so'), { code: 'ENOENT' });
      process.versions.bun = '1.4.5';
      process.stdout.write(await load('encoding.so'));
    `;
    const bytes = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', probe],
      { cwd }
    );
    expect(bytes).toEqual(
      readFileSync(join(cwd, FLOW_ASSETS_DIR, 'encoding.so'))
    );
  });

  it('ships the engine for per-run QuickJS without embedding it in Node routes', async () => {
    const { route, routePath, assetPath } = await buildRoute();
    const probe = join(dirname(routePath), 'probe.mjs');
    writeFileSync(
      probe,
      `export default ${constant(route, 'workflowLoadAsset')};\n`
    );
    const { default: loadAsset } = await import(pathToFileURL(probe).href);
    const binaries = await readQuickJSAssets(loadAsset);
    expect(Object.keys(binaries).sort()).toEqual([
      'encoding.so',
      'headers.so',
      'quickjs.wasm',
      'structured-clone.so',
      'url.so',
    ]);
    for (const bytes of Object.values(binaries)) {
      expect(route).not.toContain(
        Buffer.from(bytes).toString('base64').slice(0, 128)
      );
    }
    expect(existsSync(assetPath)).toBe(false);
  });

  it.each([
    ['quickjs', undefined],
    ['node', '1'],
    [undefined, 'true'],
  ])('ships a loadable file and inline header for VM=%s and override=%s', async (vm, override) => {
    vi.stubEnv('WORKFLOW_VM', vm);
    vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', override);
    const { route, routePath, interimBundleText, assetPath } =
      await buildRoute();
    const header = JSON.parse(
      constant(route, 'workflowQuickJSBaseline') ?? 'null'
    );
    expect(header).toMatchObject({ v: 2 });
    expect(header.ineligible).toBeUndefined();
    // Keyed to the exact code the route hands the runtime.
    expect(header.codeDigest).toBe(
      createHash('sha256').update(interimBundleText).digest('hex')
    );
    expect(route).toContain(
      'quickjsBaseline: workflowQuickJSBaseline, loadAsset: workflowLoadAsset'
    );
    // No heap bytes in the route itself.
    expect(route.length).toBeLessThan(interimBundleText.length + 4096);
    expect(existsSync(assetPath)).toBe(true);

    // The route's loader finds the file relative to the route module.
    const loader = constant(route, 'workflowLoadAsset');
    const probe = join(dirname(routePath), 'probe.mjs');
    writeFileSync(probe, `export default ${loader};\n`);
    const { default: loadAsset } = await import(pathToFileURL(probe).href);
    const bytes: Uint8Array = await loadAsset(ASSET);
    expect(Buffer.compare(bytes, readFileSync(assetPath))).toBe(0);
  });

  it('is not built in watch mode', async () => {
    vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', '1');
    const { route, assetPath } = await buildRoute(undefined, { watch: true });
    expect(route).not.toContain('quickjsBaseline');
    expect(route).not.toContain('loadAsset');
    expect(existsSync(dirname(assetPath))).toBe(false);
    expect(existsSync(assetPath)).toBe(false);
  });

  it('records an ineligible bundle inline and ships no file', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    const { route, assetPath } = await buildRoute(
      'const startedAt = Date.now();\nexport async function wf() { "use workflow"; return startedAt; }\n'
    );
    const header = JSON.parse(
      constant(route, 'workflowQuickJSBaseline') ?? 'null'
    );
    expect(header.ineligible).toMatch(/clock read/);
    expect(route).toContain('loadAsset: workflowLoadAsset');
    expect(existsSync(assetPath)).toBe(false);
  });

  describe('a bundle whose module scope throws in the QuickJS engine', () => {
    const source =
      'const fmt = new Intl.NumberFormat("en-US");\nexport async function wf() { "use workflow"; return fmt.format(1); }\n';

    it('fails the build when the build selects the QuickJS engine', async () => {
      vi.stubEnv('WORKFLOW_VM', 'quickjs');
      await expect(buildRoute(source)).rejects.toThrow(
        /threw while evaluating in the QuickJS engine[\s\S]*Intl\.NumberFormat/
      );
    });

    it('does not fail an opted-in build for the node engine', async () => {
      vi.stubEnv('WORKFLOW_QUICKJS_PREBUILT_BASELINE', '1');
      const { route, assetPath } = await buildRoute(source);
      const header = JSON.parse(
        constant(route, 'workflowQuickJSBaseline') ?? 'null'
      );
      expect(header.ineligible).toMatch(/module scope threw/);
      expect(existsSync(assetPath)).toBe(false);
    });
  });
});
