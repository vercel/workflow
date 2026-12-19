import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config } from '@oclif/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Validate, { formatBundleIssue } from './validate.js';

/**
 * Runs `workflow validate` in `cwd` and returns what it printed and the exit
 * code it set. `BaseCommand.finally()` calls `process.exit()`, so that is
 * stubbed.
 */
async function runValidate(
  cwd: string,
  argv: string[]
): Promise<{ stdout: string; exitCode: number | undefined }> {
  const config = await Config.load(
    fileURLToPath(new URL('../..', import.meta.url))
  );
  const printed: string[] = [];
  // oclif's `this.log()` and `--json` output go through `console.log`.
  const log = vi
    .spyOn(console, 'log')
    .mockImplementation((...args: unknown[]) => {
      printed.push(`${args.map(String).join(' ')}\n`);
    });
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  const previousCwd = process.cwd();
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  process.chdir(cwd);
  try {
    await Validate.run(argv, config);
    return {
      stdout: printed.join(''),
      exitCode: process.exitCode as number | undefined,
    };
  } finally {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    exit.mockRestore();
    log.mockRestore();
  }
}

describe('workflow validate --bundle', () => {
  const projects: string[] = [];

  afterEach(() => {
    for (const project of projects.splice(0)) {
      rmSync(project, { recursive: true, force: true });
    }
  });

  function createProject(files: Record<string, string>): string {
    const project = mkdtempSync(
      join(realpathSync(tmpdir()), 'workflow-validate-')
    );
    projects.push(project);
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), contents);
    }
    return project;
  }

  // A helper that hashes with node:crypto, re-exported through a barrel
  // next to a step, so only the barrel connects it to the workflow.
  const barrelProject = {
    'workflows/order.ts': [
      "import { checksum, saveOrder } from '../lib';",
      'export async function order(input: string) {',
      '  "use workflow";',
      '  await saveOrder(input);',
      '  return checksum(input);',
      '}',
    ].join('\n'),
    'lib/index.ts': "export * from './steps';\nexport * from './checksum';",
    'lib/steps.ts': [
      'export async function saveOrder(input: string) {',
      '  "use step";',
      '  return input;',
      '}',
    ].join('\n'),
    'lib/checksum.ts': [
      "import { createHash } from 'node:crypto';",
      'export const checksum = (value: string) =>',
      "  createHash('md5').update(value).digest('hex');",
    ].join('\n'),
  };

  it('reports a Node.js module reached through a barrel and fails with --strict', async () => {
    const project = createProject(barrelProject);

    const { stdout, exitCode } = await runValidate(project, [
      '--bundle',
      '--strict',
    ]);

    expect(stdout).toContain('Workflow bundle: built from 1 workflow file');
    expect(stdout).toContain('"node:crypto" which is a Node.js module');
    expect(stdout).toContain(
      [
        '    Import chain from the workflow file:',
        '      workflows/order.ts',
        '      → lib/index.ts',
        '      → lib/checksum.ts',
        '      → "node:crypto"',
      ].join('\n')
    );
    expect(stdout).toContain('at lib/checksum.ts:3:3');
    expect(exitCode).toBe(1);
  });

  it('includes the bundle result in --json output', async () => {
    const project = createProject(barrelProject);

    const { stdout } = await runValidate(project, ['--bundle', '--json']);

    const output = JSON.parse(stdout);
    expect(output.totalIssues).toBe(1);
    expect(output.bundle.workflowFiles).toEqual(['workflows/order.ts']);
    expect(output.bundle.errors).toHaveLength(1);
    expect(output.bundle.errors[0].text).toContain('→ lib/checksum.ts');
  });

  it('passes a project whose workflows only call Node.js code from steps', async () => {
    const project = createProject({
      ...barrelProject,
      'lib/index.ts': "export * from './steps';",
      'workflows/order.ts': [
        "import { saveOrder } from '../lib';",
        'export async function order(input: string) {',
        '  "use workflow";',
        '  return saveOrder(input);',
        '}',
      ].join('\n'),
    });

    const { stdout, exitCode } = await runValidate(project, [
      '--bundle',
      '--strict',
    ]);

    expect(stdout).toContain('No bundle issues found.');
    expect(exitCode).toBeUndefined();
  });

  it('does not build the bundle without --bundle', async () => {
    const project = createProject(barrelProject);

    const { stdout, exitCode } = await runValidate(project, ['--strict']);

    expect(stdout).not.toContain('Workflow bundle');
    expect(exitCode).toBeUndefined();
  });
});

describe('formatBundleIssue', () => {
  it('indents the message and adds a 1-based location', () => {
    expect(
      formatBundleIssue(
        {
          text: 'Something failed.\n\nLearn more: https://example.com',
          location: {
            file: 'lib/a.ts',
            line: 4,
            column: 2,
            lineText: '  use(fs);',
          },
        },
        '/project'
      )
    ).toBe(
      [
        '    Something failed.',
        '',
        '    Learn more: https://example.com',
        '',
        '    at lib/a.ts:4:3',
        '      use(fs);',
      ].join('\n')
    );
  });
});
