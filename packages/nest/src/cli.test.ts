import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = mkdtempSync(join(tmpdir(), 'workflow-nest-cli-'));
const cliPath = join(appDir, 'cli.mjs');

beforeAll(async () => {
  writeFileSync(join(appDir, 'entry.js'), 'export default () => {};\n');
  await build({
    entryPoints: [fileURLToPath(new URL('./cli.ts', import.meta.url))],
    outfile: cliPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'stub-builders',
        setup(builder) {
          builder.onResolve(
            { filter: /^\.\/(vercel-)?builder\.js$/ },
            (args) => ({
              path: args.path,
              namespace: 'stub-builder',
            })
          );
          builder.onLoad({ filter: /.*/, namespace: 'stub-builder' }, () => ({
            contents: `
              class Builder {
                constructor(options) {
                  console.log('instrumentation=' + (options.instrumentation ?? '<unset>'));
                }
                async build() {}
              }
              export { Builder as NestVercelBuilder, Builder as NestLocalBuilder };
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
});

afterAll(() => {
  rmSync(appDir, { recursive: true, force: true });
});

function runBuild(args: string[]) {
  return spawnSync(process.execPath, [cliPath, 'build', ...args], {
    cwd: appDir,
    encoding: 'utf8',
    env: { ...process.env, VERCEL: '' },
  });
}

describe('workflow-nest build --instrumentation', () => {
  it.each([
    ['last argument', ['--vercel', '--entry', 'entry.js', '--instrumentation']],
    [
      'before another flag',
      ['--instrumentation', '--vercel', '--entry', 'entry.js'],
    ],
    [
      'empty argument',
      ['--vercel', '--entry', 'entry.js', '--instrumentation', ''],
    ],
    ['local build', ['--instrumentation']],
    [
      'missing repeated value',
      [
        '--vercel',
        '--entry',
        'entry.js',
        '--instrumentation',
        './setup.ts',
        '--instrumentation',
      ],
    ],
  ])('rejects a missing path: %s', (_description, args) => {
    const result = runBuild(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Invalid --instrumentation: expected a path.'
    );
    expect(result.stdout).not.toContain('instrumentation=');
  });

  it('passes a supplied path to the Vercel builder', () => {
    const result = runBuild([
      '--vercel',
      '--entry',
      'entry.js',
      '--instrumentation',
      './setup.ts',
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('instrumentation=./setup.ts');
  });

  it('leaves instrumentation unset when the option is absent', () => {
    const result = runBuild(['--vercel', '--entry', 'entry.js']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('instrumentation=<unset>');
  });
});
