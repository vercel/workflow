import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkWorkflowBundle } from './workflow-bundle-check.js';

/**
 * Runs the in-memory bundle check behind `workflow validate --bundle` against
 * real projects, so the SWC transform, discovery and esbuild all take part.
 */
describe('checkWorkflowBundle', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const projects: string[] = [];

  afterEach(() => {
    for (const project of projects) {
      rmSync(project, { recursive: true, force: true });
    }
    projects.length = 0;
  });

  /** Fixtures live under this package so `workflow` resolves for them. */
  function createProject(files: Record<string, string>): string {
    const project = mkdtempSync(join(import.meta.dirname, '.bundle-check-'));
    projects.push(project);
    for (const [relativePath, contents] of Object.entries(files)) {
      const absolutePath = join(project, relativePath);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, contents, 'utf8');
    }
    return project;
  }

  const stepFile = [
    "import { createHash } from 'node:crypto';",
    'export async function hashStep(value: string) {',
    '  "use step";',
    "  return createHash('sha256').update(value).digest('hex');",
    '}',
  ].join('\n');

  it('passes a project whose workflows only call Node.js code from steps', async () => {
    const project = createProject({
      'workflows/order.ts': [
        "import { hashStep } from '../lib/steps';",
        'export async function order(input: string) {',
        '  "use workflow";',
        '  return hashStep(input);',
        '}',
      ].join('\n'),
      'lib/steps.ts': stepFile,
    });

    const result = await checkWorkflowBundle({
      workingDir: project,
      projectRoot: repoRoot,
    });

    expect(result).toEqual({
      workflowFiles: ['workflows/order.ts'],
      errors: [],
    });
    // The bundle is never written into the project.
    expect(existsSync(join(project, '.well-known'))).toBe(false);
  });

  it('reports a Node.js module reached through a barrel with its import chain', async () => {
    const project = createProject({
      'workflows/order.ts': [
        "import { checksum } from '../lib';",
        'export async function order(input: string) {',
        '  "use workflow";',
        '  return checksum(input);',
        '}',
      ].join('\n'),
      'lib/index.ts': "export * from './steps';\nexport * from './checksum';",
      'lib/steps.ts': stepFile,
      'lib/checksum.ts': [
        "import { createHash } from 'node:crypto';",
        'export const checksum = (value: string) =>',
        "  createHash('md5').update(value).digest('hex');",
      ].join('\n'),
    });

    const result = await checkWorkflowBundle({
      workingDir: project,
      projectRoot: repoRoot,
    });

    expect(result.workflowFiles).toEqual(['workflows/order.ts']);
    expect(result.errors).toHaveLength(1);
    const [error] = result.errors;
    expect(error.text).toContain('"node:crypto" which is a Node.js module');
    expect(error.text).toContain(
      [
        'Import chain from the workflow file:',
        '  workflows/order.ts',
        '  → lib/index.ts',
        '  → lib/checksum.ts',
        '  → "node:crypto"',
      ].join('\n')
    );
    expect(error.location).toMatchObject({ line: 3 });
    expect(error.location?.file).toMatch(/lib[\\/]checksum\.ts$/);
  });

  it('reports a dependency the workflow sandbox cannot load', async () => {
    const project = createProject({
      'node_modules/dyn-pkg/package.json': JSON.stringify({
        name: 'dyn-pkg',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/dyn-pkg/index.js':
        'module.exports.load = (name) => require(name);',
      'workflows/dyn.ts': [
        "import { load } from 'dyn-pkg';",
        'export async function dyn() {',
        '  "use workflow";',
        "  return load('x');",
        '}',
      ].join('\n'),
    });

    const result = await checkWorkflowBundle({
      workingDir: project,
      projectRoot: repoRoot,
    });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].text).toContain(
      'Workflow bundle cannot run in the workflow sandbox.'
    );
  });

  it('returns no errors when the project has no workflows', async () => {
    const project = createProject({ 'lib/steps.ts': stepFile });

    const result = await checkWorkflowBundle({
      workingDir: project,
      projectRoot: repoRoot,
    });

    expect(result).toEqual({ workflowFiles: [], errors: [] });
  });
});
