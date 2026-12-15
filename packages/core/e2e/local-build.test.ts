import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { usesVercelWorld } from '../../utils/src/world-target';
import { getWorkbenchAppPath } from './utils';

interface CommandResult {
  stdout: string;
  stderr: string;
  output: string;
}

async function runCommandWithLiveOutput(
  command: string,
  args: string[],
  cwd: string
): Promise<CommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let output = '';

    child.stdout?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : String(chunk);
      process.stdout.write(chunk);
      stdout += text;
      output += text;
    });

    child.stderr?.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : String(chunk);
      process.stderr.write(chunk);
      stderr += text;
      output += text;
    });

    child.once('error', reject);

    child.once('close', (code, signal) => {
      if (code !== 0) {
        const exitInfo = signal
          ? `signal ${signal}`
          : `exit code ${String(code)}`;
        reject(
          new Error(
            `Command "${command} ${args.join(' ')}" failed with ${exitInfo}\n${output}`
          )
        );
        return;
      }

      resolve({ stdout, stderr, output });
    });
  });
}

/**
 * Read a file if it exists, return null otherwise.
 */
async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Projects that use the VercelBuildOutputAPIBuilder and produce ESM step registration bundles.
 */
const ESM_STEP_REGISTRATION_PROJECTS: Record<string, string> = {
  example:
    '.vercel/output/functions/.well-known/workflow/v1/flow.func/__step_registrations.mjs',
};

const LEGACY_STEP_ROUTE_PATHS: Record<string, string> = {
  example: '.vercel/output/functions/.well-known/workflow/v1/step.func',
  'nextjs-webpack': 'app/.well-known/workflow/v1/step',
  'nextjs-turbopack': 'app/.well-known/workflow/v1/step',
};

const DIAGNOSTICS_MANIFEST_PATHS: Record<string, string> = {
  example: '.vercel/output/diagnostics/workflows-manifest.json',
  'nextjs-webpack': '.next/diagnostics/workflows-manifest.json',
  'nextjs-turbopack': '.next/diagnostics/workflows-manifest.json',
};

/**
 * Where a local production build puts the QuickJS engine's prebuilt baseline
 * heap, which the flow route reads at runtime. Nest is missing because it
 * builds at application startup, where the runtime computes the heap in
 * memory instead.
 */
const QUICKJS_BASELINE_ASSET_PATHS: Record<string, string> = {
  example:
    '.vercel/output/functions/.well-known/workflow/v1/flow.func/__workflow_assets/quickjs-baseline.bin',
  'nextjs-webpack':
    'app/.well-known/workflow/v1/flow/__workflow_assets/quickjs-baseline.bin',
  'nextjs-turbopack':
    'app/.well-known/workflow/v1/flow/__workflow_assets/quickjs-baseline.bin',
  nitro: '.output/server/__workflow_assets/quickjs-baseline.bin',
  vite: '.output/server/__workflow_assets/quickjs-baseline.bin',
  nuxt: '.output/server/__workflow_assets/quickjs-baseline.bin',
  hono: '.output/server/__workflow_assets/quickjs-baseline.bin',
  express: '.output/server/__workflow_assets/quickjs-baseline.bin',
  fastify: '.output/server/__workflow_assets/quickjs-baseline.bin',
  'tanstack-start': '.output/server/__workflow_assets/quickjs-baseline.bin',
  sveltekit: 'build/server/__workflow_assets/quickjs-baseline.bin',
};

/**
 * Next.js ships the flow function's files by its traces, so the baseline
 * must be in the flow route's trace, not only on disk.
 */
const NEXT_FLOW_ROUTE_TRACE =
  '.next/server/app/.well-known/workflow/v1/flow/route.js.nft.json';

const SOURCE_MAP_WARNING = 'failed to read input source map';
const SOURCE_MAP_FIXTURE_PACKAGE = 'workflow-sourcemap-warning-fixture';
const SOURCE_MAP_COMMENT = '//# sourceMapping' + 'URL=index.js.map';

async function writeFileWithParents(
  filePath: string,
  content: string
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function setupNextSourceMapWarningFixture(
  appPath: string
): Promise<() => Promise<void>> {
  const packageDir = path.join(
    appPath,
    'node_modules',
    SOURCE_MAP_FIXTURE_PACKAGE
  );
  const workflowPath = path.join(
    appPath,
    'workflows',
    'source-map-warning-fixture.ts'
  );

  await writeFileWithParents(
    path.join(packageDir, 'package.json'),
    JSON.stringify(
      {
        name: SOURCE_MAP_FIXTURE_PACKAGE,
        version: '0.0.0',
        type: 'module',
        main: './index.js',
        types: './index.d.ts',
      },
      null,
      2
    )
  );
  await writeFileWithParents(
    path.join(packageDir, 'index.js'),
    `export const sourceMapWarningFixtureValue = Symbol.for('workflow-serialize').description ?? 'workflow-serialize';
${SOURCE_MAP_COMMENT}
`
  );
  await writeFileWithParents(
    path.join(packageDir, 'index.d.ts'),
    `export declare const sourceMapWarningFixtureValue: string;
`
  );
  await writeFileWithParents(
    workflowPath,
    `import { sourceMapWarningFixtureValue } from '${SOURCE_MAP_FIXTURE_PACKAGE}';

async function readSourceMapWarningFixture() {
  'use step';
  return sourceMapWarningFixtureValue;
}

export async function sourceMapWarningFixtureWorkflow() {
  'use workflow';
  return readSourceMapWarningFixture();
}
`
  );

  return async () => {
    await Promise.all([
      fs.rm(packageDir, { recursive: true, force: true }),
      fs.rm(workflowPath, { force: true }),
    ]);
  };
}

async function hasAstroBaseline(appPath: string) {
  const dist = path.join(appPath, 'dist');
  const asset = '__workflow_assets/quickjs-baseline.bin';
  await expect(
    fs.access(path.join(dist, 'client', asset))
  ).rejects.toMatchObject({
    code: 'ENOENT',
  });

  const server = path.join(dist, 'server');
  if (existsSync(path.join(server, asset))) return true;

  // Without a private emitter, verify the bytes in the final server chunk
  // against the baseline header, not just the builder's intermediate route.
  for (const name of await fs.readdir(server, { recursive: true })) {
    if (!/\.m?js$/.test(name)) continue;
    const code = await fs.readFile(path.join(server, name), 'utf8');
    if (!code.includes('assetDigest')) continue;
    const inline =
      /case ["']quickjs-baseline\.bin["']:\s*return Buffer\.from\(["']([A-Za-z0-9+/=]+)["'],\s*["']base64["']\)/.exec(
        code
      )?.[1];
    if (inline) {
      const digest = createHash('sha256')
        .update(inline, 'base64')
        .digest('hex');
      expect(code).toContain(digest);
      return true;
    }
  }
  return false;
}

describe.each([
  'example',
  'nextjs-webpack',
  'nextjs-turbopack',
  'nitro',
  'vite',
  'sveltekit',
  'nuxt',
  'hono',
  'express',
  'fastify',
  'nest',
  'astro',
  'tanstack-start',
])('e2e', (project) => {
  test('builds without errors', { timeout: 180_000 }, async () => {
    // skip if we're targeting specific app to test
    if (process.env.APP_NAME && project !== process.env.APP_NAME) {
      return;
    }

    const appPath = getWorkbenchAppPath(project);
    const cleanup =
      project === 'nextjs-turbopack'
        ? await setupNextSourceMapWarningFixture(appPath)
        : async () => {};
    const preserveFixtureForBuiltOutput =
      project === 'nextjs-turbopack' && process.env.CI === 'true';

    if (project === 'sveltekit') {
      const importResult = await runCommandWithLiveOutput(
        process.execPath,
        [
          '-e',
          "import('workflow/sveltekit').then(() => console.log('workflow/sveltekit import ok')).catch((error) => { console.error(error); process.exit(1); })",
        ],
        appPath
      );

      expect(importResult.output).toContain('workflow/sveltekit import ok');
    }

    let result: CommandResult;
    try {
      result = await runCommandWithLiveOutput('pnpm', ['build'], appPath);
    } finally {
      // CI starts the just-built app in the same prepared workbench path after
      // this test. Turbopack production bundles can retain references to the
      // fixture package/source, so keep them available until the job ends.
      if (!preserveFixtureForBuiltOutput) {
        await cleanup();
      }
    }

    expect(result.output).not.toContain('Error:');
    expect(result.output).not.toContain(SOURCE_MAP_WARNING);

    const diagnosticsManifestPath = usesVercelWorld()
      ? '.vercel/output/diagnostics/workflows-manifest.json'
      : DIAGNOSTICS_MANIFEST_PATHS[project];
    if (diagnosticsManifestPath) {
      const resolvedDiagnosticsManifestPath = path.join(
        appPath,
        diagnosticsManifestPath
      );
      await fs.access(resolvedDiagnosticsManifestPath);
    }

    // Verify ESM step bundles use native import.meta (no CJS polyfill needed)
    const esmBundlePath = ESM_STEP_REGISTRATION_PROJECTS[project];
    if (esmBundlePath) {
      const bundleContent = await readFileIfExists(
        path.join(appPath, esmBundlePath)
      );
      expect(bundleContent).not.toBeNull();
      // ESM output should NOT contain CJS polyfill
      expect(bundleContent).not.toContain('var __import_meta_url');
      expect(bundleContent).not.toContain('pathToFileURL(__filename)');
    }

    const baselineAssetPath = QUICKJS_BASELINE_ASSET_PATHS[project];
    const override =
      process.env.WORKFLOW_QUICKJS_PREBUILT_BASELINE?.toLowerCase();
    const expectBaseline =
      override === '1' ||
      override === 'true' ||
      (override !== '0' &&
        override !== 'false' &&
        process.env.WORKFLOW_VM?.toLowerCase() === 'quickjs');
    if (project === 'astro' && !process.env.VERCEL) {
      expect(await hasAstroBaseline(appPath)).toBe(expectBaseline);
    }
    if (baselineAssetPath && !process.env.VERCEL) {
      const assetPath = path.join(appPath, baselineAssetPath);
      const engineFiles = [
        'quickjs.wasm',
        'encoding.so',
        'headers.so',
        'url.so',
        'structured-clone.so',
      ];
      for (const name of engineFiles) {
        const bytes = await fs.readFile(
          path.join(path.dirname(assetPath), name)
        );
        expect(bytes.subarray(0, 4).toString()).toBe('\0asm');
      }
      if (expectBaseline) {
        await fs.access(assetPath);
      } else {
        await expect(fs.access(assetPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
      if (project.startsWith('nextjs-')) {
        const trace = JSON.parse(
          await fs.readFile(path.join(appPath, NEXT_FLOW_ROUTE_TRACE), 'utf8')
        ) as { files: string[] };
        for (const name of engineFiles) {
          expect(
            trace.files.some((file) =>
              file.endsWith(`/__workflow_assets/${name}`)
            )
          ).toBe(true);
        }
        expect(
          trace.files.some((file) =>
            file.endsWith(`/${path.basename(baselineAssetPath)}`)
          )
        ).toBe(expectBaseline);
      }
    }

    const legacyStepRoutePath = LEGACY_STEP_ROUTE_PATHS[project];
    if (legacyStepRoutePath) {
      await expect(
        fs.access(path.join(appPath, legacyStepRoutePath))
      ).rejects.toThrow();
    }
  });
});
