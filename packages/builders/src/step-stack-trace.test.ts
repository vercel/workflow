import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BaseBuilder } from './base-builder.js';

class TestBuilder extends BaseBuilder {
  async build(): Promise<void> {}

  public createSteps(stepFile: string, outfile: string) {
    return this.createStepsBundle({
      inputFiles: [stepFile],
      outfile,
      externalizeNonSteps: true,
      bundleTransitiveLocalStepDependencies: true,
      rewriteTsExtensions: true,
    });
  }
}

function writeFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
}

function lineOf(source: string, text: string): number {
  return source.split('\n').findIndex((line) => line.includes(text)) + 1;
}

function runStepAndGetStack(file: string, cwd: string): string {
  return execFileSync(
    process.execPath,
    [
      '--enable-source-maps',
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(pathToFileURL(file).href)});
const steps = globalThis[Symbol.for('@workflow/core//registeredSteps')];
try { await [...steps.values()][0]({ id: 'x' }); } catch (error) { console.log(error.stack); }`,
    ],
    { encoding: 'utf8', cwd, stdio: 'pipe' }
  );
}

const stepSource = `export interface Order {
  id: string;
  items: string[];
  total: number;
}

type Status = 'open' | 'closed';

export const label = (status: Status): string => status.toUpperCase();

export async function failStep(order: Order) {
  'use step';
  const note: string = label('open');
  throw new Error(\`boom \${order.id} \${note}\`);
}
`;

describe('step bundle stack traces', () => {
  let testRoot: string;
  let stepFile: string;
  let outfile: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realpathSync(tmpdir()), 'workflow-stack-'));
    stepFile = join(testRoot, 'example', 'workflows', 'fail.ts');
    outfile = join(testRoot, '.workflow', 'steps.mjs');
    writeFile(
      join(testRoot, 'node_modules', 'workflow', 'package.json'),
      JSON.stringify({ name: 'workflow', version: '1.0.0' })
    );
    writeFile(
      join(testRoot, 'node_modules', 'workflow', 'internal', 'builtins.js'),
      'export const __builtins = true;\n'
    );
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  function buildSteps() {
    return new TestBuilder({
      buildTarget: 'standalone',
      workingDir: testRoot,
      dirs: ['.'],
      sourcemap: 'inline',
      stepsBundlePath: outfile,
      workflowsBundlePath: join(testRoot, '.workflow', 'workflows.mjs'),
      webhookBundlePath: join(testRoot, '.workflow', 'webhook.mjs'),
    }).createSteps(stepFile, outfile);
  }

  it('points step frames at the original file and line', async () => {
    writeFile(stepFile, stepSource);
    await buildSteps();

    const stack = runStepAndGetStack(outfile, testRoot);

    expect(stack).toContain('boom x OPEN');
    expect(stack).toContain(`${stepFile}:${lineOf(stepSource, 'throw')}:`);
  });

  const helperSource = `export interface Order {
  id: string;
}

export function checkOrder(order: Order): never {
  throw new Error(\`bad order \${order.id}\`);
}
`;

  type MapLayout = {
    mapPath: string;
    sourceRoot?: (lib: string) => string;
    sources: (lib: string) => (string | null)[];
  };

  async function buildWithCompiledImport({
    mapPath,
    sourceRoot,
    sources,
  }: MapLayout) {
    const lib = join(testRoot, 'lib');
    const jsFile = join(lib, 'dist', 'check.js');
    const compiled = await transform(helperSource, {
      loader: 'ts',
      format: 'esm',
      sourcemap: 'external',
    });
    const map = JSON.parse(compiled.map);
    writeFile(join(lib, 'src', 'check.ts'), helperSource);
    writeFile(
      join(lib, mapPath),
      JSON.stringify({
        ...map,
        sourceRoot: sourceRoot?.(lib),
        sources: sources(lib),
      })
    );
    writeFile(
      jsFile,
      `${compiled.code}//# sourceMappingURL=${relative(dirname(jsFile), join(lib, mapPath))}\n`
    );
    writeFile(
      stepFile,
      `import { checkOrder } from '../../lib/dist/check.js';

export async function failStep(order: { id: string }) {
  'use step';
  checkOrder(order);
}
`
    );
    await buildSteps();
    return runStepAndGetStack(outfile, testRoot);
  }

  it.each<[string, MapLayout]>([
    [
      'beside the file',
      { mapPath: 'dist/check.js.map', sources: () => ['../src/check.ts'] },
    ],
    [
      'in a sibling folder',
      { mapPath: 'src/check.js.map', sources: () => ['check.ts'] },
    ],
    [
      'in a child folder',
      {
        mapPath: 'dist/maps/check.js.map',
        sources: () => ['../../src/check.ts'],
      },
    ],
    [
      'in a parent folder',
      { mapPath: 'check.js.map', sources: () => ['src/check.ts'] },
    ],
    [
      'with a relative sourceRoot',
      {
        mapPath: 'maps/check.js.map',
        sourceRoot: () => '../src',
        sources: () => ['check.ts'],
      },
    ],
    [
      'with a file URL sourceRoot',
      {
        mapPath: 'maps/check.js.map',
        sourceRoot: (lib) => pathToFileURL(join(lib, 'src')).href,
        sources: () => ['check.ts'],
      },
    ],
    [
      'with an absolute path source',
      {
        mapPath: 'maps/check.js.map',
        sources: (lib) => [join(lib, 'src', 'check.ts')],
      },
    ],
    [
      'with a null source',
      {
        mapPath: 'maps/check.js.map',
        sources: () => ['../src/check.ts', null],
      },
    ],
  ])('follows a compiled import source map %s', async (_, layout) => {
    const stack = await buildWithCompiledImport(layout);

    expect(stack).toContain('bad order x');
    expect(stack).toContain(
      `${join(testRoot, 'lib', 'src', 'check.ts')}:${lineOf(helperSource, 'throw')}:`
    );
  });

  it('keeps a source with its own URL scheme as is', async () => {
    const stack = await buildWithCompiledImport({
      mapPath: 'maps/check.js.map',
      sourceRoot: () => 'webpack://lib/',
      sources: () => ['src/check.ts'],
    });

    expect(stack).toContain(
      `webpack://lib/src/check.ts:${lineOf(helperSource, 'throw')}:`
    );
  });
});
