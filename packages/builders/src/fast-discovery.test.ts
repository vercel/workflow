import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BaseBuilder, type DiscoveredEntries } from './base-builder.js';
import {
  importParents,
  parentHasChild,
} from './discover-entries-esbuild-plugin.js';
import type { StandaloneConfig } from './types.js';

class TestBuilder extends BaseBuilder {
  async build(): Promise<void> {
    // no-op
  }

  public discoverEntriesPublic(
    inputs: string[],
    outdir: string,
    tsconfigPath?: string
  ): Promise<DiscoveredEntries> {
    return this.discoverEntries(inputs, outdir, tsconfigPath);
  }

  public createRouteImportSpecifierPublic(
    file: string,
    routeDir: string
  ): string {
    return this.createRouteImportSpecifier(file, routeDir);
  }
}

const realTmpdir = realpathSync(tmpdir());

function normalize(path: string): string {
  return path.replace(/\\/g, '/');
}

function writeFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
}

function createBuilder(workingDir: string): TestBuilder {
  const config: StandaloneConfig = {
    buildTarget: 'standalone',
    workingDir,
    dirs: ['.'],
    stepsBundlePath: join(workingDir, 'steps.js'),
    workflowsBundlePath: join(workingDir, 'workflows.js'),
    webhookBundlePath: join(workingDir, 'webhook.js'),
  };
  return new TestBuilder(config);
}

describe('fast workflow discovery', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realTmpdir, 'workflow-fast-discovery-'));
    importParents.clear();
  });

  afterEach(() => {
    importParents.clear();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('discovers transitive relative step imports and tracks the parent chain', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'workflow.ts');
    const stepFile = join(testRoot, 'src', 'step.ts');

    writeFile(entryFile, `import './workflow';\n`);
    writeFile(workflowFile, `import { doStep } from './step';\nvoid doStep;\n`);
    writeFile(
      stepFile,
      `export async function doStep() {
  'use step';
  return 1;
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSteps).toEqual(new Set([normalize(stepFile)]));
    expect(parentHasChild(normalize(entryFile), normalize(stepFile))).toBe(
      true
    );
  });

  it('discovers relative JS imports whose basename includes .step', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'hello.step.js');

    writeFile(entryFile, `import './hello.step';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(parentHasChild(normalize(entryFile), normalize(workflowFile))).toBe(
      true
    );
  });

  it('discovers workflow files reached through an imported package re-export', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const packageRoot = join(testRoot, 'node_modules', 'workflow-pkg');
    const packageIndex = join(packageRoot, 'index.js');
    const packageWorkflow = join(packageRoot, 'workflow.js');

    writeFile(entryFile, `import { run } from 'workflow-pkg';\nvoid run;\n`);
    writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'workflow-pkg',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          workflow: '^1.0.0',
        },
      })
    );
    writeFile(packageIndex, `export { run } from './workflow.js';\n`);
    writeFile(
      packageWorkflow,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(packageWorkflow)])
    );
    expect(
      parentHasChild(normalize(packageIndex), normalize(packageWorkflow))
    ).toBe(true);
  });

  it('uses the workflow package export condition when discovering SDK stdlib steps', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowPackageRoot = join(testRoot, 'node_modules', 'workflow');
    const workflowEntry = join(workflowPackageRoot, 'workflow.js');
    const workflowRequireEntry = join(
      workflowPackageRoot,
      'typescript-plugin.cjs'
    );
    const stdlibFile = join(workflowPackageRoot, 'stdlib.js');

    writeFile(
      entryFile,
      `import { fetch } from 'workflow';

export async function run() {
  'use workflow';
  return fetch('https://example.com');
}
`
    );
    writeFile(
      join(workflowPackageRoot, 'package.json'),
      JSON.stringify({
        name: 'workflow',
        version: '1.0.0',
        exports: {
          '.': {
            workflow: './workflow.js',
            require: './typescript-plugin.cjs',
            default: './index.js',
          },
        },
      })
    );
    writeFile(
      workflowEntry,
      `export * from './stdlib.js';
`
    );
    writeFile(
      workflowRequireEntry,
      `module.exports = {};
`
    );
    writeFile(
      stdlibFile,
      `export async function fetch(...args) {
  'use step';
  return globalThis.fetch(...args);
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSteps).toEqual(
      new Set([normalize(stdlibFile)])
    );
    expect(
      parentHasChild(normalize(workflowEntry), normalize(stdlibFile))
    ).toBe(true);
  });

  it('discovers files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', '_workflows.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'workflow.ts');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import { allWorkflows } from '@/_workflows';\n`);
    writeFile(
      registryFile,
      `import * as workflow from './workflows/workflow';
export const allWorkflows = { workflow };
`
    );
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(parentHasChild(normalize(entryFile), normalize(workflowFile))).toBe(
      true
    );
  });

  it('discovers dotted files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', 'workflows', 'hello.index.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'hello.ts');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(
      entryFile,
      `import { helloWorkflow } from '@/workflows/hello.index';\n`
    );
    writeFile(registryFile, `export { helloWorkflow } from './hello';\n`);
    writeFile(
      workflowFile,
      `export async function helloWorkflow() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('ignores non-source files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const assetFile = join(testRoot, 'src', 'styles', 'app.css');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import '@/styles/app.css';\n`);
    writeFile(assetFile, `'use workflow';\n`);

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(new Set());
  });

  it('discovers path aliases inherited through tsconfig extends', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'workflow.ts');
    const baseTsconfigFile = join(testRoot, 'tsconfig.base.json');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      baseTsconfigFile,
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@base/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(
      tsconfigFile,
      JSON.stringify({
        extends: './tsconfig.base.json',
      })
    );
    writeFile(entryFile, `import { run } from '@base/workflows/workflow';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('discovers path aliases with multiple wildcards', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(
      testRoot,
      'src',
      'features',
      'billing',
      'flows',
      'charge.ts'
    );
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@feature/*/workflow/*': ['./src/features/*/flows/*'],
          },
        },
      })
    );
    writeFile(
      entryFile,
      `import { charge } from '@feature/billing/workflow/charge';\n`
    );
    writeFile(
      workflowFile,
      `export async function charge() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('uses nearest nested jsconfig aliases in monorepo packages', async () => {
    const rootTsconfigFile = join(testRoot, 'tsconfig.json');
    const packageRoot = join(testRoot, 'packages', 'app');
    const entryFile = join(packageRoot, 'src', 'entry.js');
    const workflowFile = join(packageRoot, 'src', 'workflow.js');

    writeFile(
      rootTsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@root/*': ['./root/*'],
          },
        },
      })
    );
    writeFile(
      join(packageRoot, 'jsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          paths: {
            '#/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import { run } from '#/workflow';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('only treats serde files as registration candidates when they define static serde methods', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const reducerFile = join(testRoot, 'src', 'reducer.ts');
    const serdeFile = join(testRoot, 'src', 'serde.ts');

    writeFile(
      entryFile,
      `import './reducer';
import './serde';
`
    );
    writeFile(
      reducerFile,
      `import { WORKFLOW_SERIALIZE } from '@workflow/serde';

export function reducer(value: unknown) {
  return value?.constructor?.[WORKFLOW_SERIALIZE];
}
`
    );
    writeFile(
      serdeFile,
      `import { WORKFLOW_SERIALIZE as WS } from '@workflow/serde';

export class Value {
  static classId = 'Value';
  static [WS](value: Value) {
    return value;
  }
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(
      new Set([normalize(serdeFile)])
    );
  });

  it('categorizes step, workflow, and serde usage independently', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const stepFile = join(testRoot, 'src', 'step.ts');
    const workflowFile = join(testRoot, 'src', 'workflow.ts');
    const serdeFile = join(testRoot, 'src', 'serde.ts');

    writeFile(
      entryFile,
      `import './step';
import './workflow';
import './serde';
`
    );
    writeFile(
      stepFile,
      `export async function runStep() {
  'use step';
  return 'ok';
}
`
    );
    writeFile(
      workflowFile,
      `export async function runWorkflow() {
  'use workflow';
  return 'ok';
}
`
    );
    writeFile(
      serdeFile,
      `export class Value {
  static classId = 'Value';
  static [Symbol.for('workflow-serialize')](value: Value) {
    return value;
  }
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSteps).toEqual(new Set([normalize(stepFile)]));
    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(discovered.discoveredSerdeFiles).toEqual(
      new Set([normalize(serdeFile)])
    );
  });

  it('ignores serde examples that only appear inside comments', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const docsFile = join(testRoot, 'src', 'docs.ts');

    writeFile(entryFile, `import './docs';\n`);
    writeFile(
      docsFile,
      `/**
 * import { WORKFLOW_SERIALIZE } from '@workflow/serde';
 *
 * class Example {
 *   static [WORKFLOW_SERIALIZE](value) {
 *     return value;
 *   }
 * }
 */
export const WORKFLOW_SERIALIZE = Symbol.for('workflow-serialize');
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  it('ignores serde examples that only appear inside string literals', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const messagesFile = join(testRoot, 'src', 'messages.ts');

    writeFile(entryFile, `import './messages';\n`);
    writeFile(
      messagesFile,
      `import { WORKFLOW_SERIALIZE } from '@workflow/serde';

export const hint =
  'Define it as: static [WORKFLOW_SERIALIZE](value) { ... }';
export const symbolHint = "static [Symbol.for('workflow-serialize')](value)";
export const templateHint = \`static [WS](value) for \${WORKFLOW_SERIALIZE.toString()}\`;
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  it("does not treat the builder's own serde checker as a serde file", async () => {
    // The checker's error messages quote `static [WORKFLOW_SERIALIZE](...)`.
    // It is reachable from any project whose config file imports a framework
    // integration, and bundling it pulls builder-only dependencies (such as
    // the `builtin-modules` JSON import) into every step bundle.
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const checkerFile = join(testRoot, 'src', 'serde-checker.ts');

    writeFile(entryFile, `import './serde-checker';\n`);
    writeFile(
      checkerFile,
      readFileSync(new URL('../src/serde-checker.ts', import.meta.url), 'utf-8')
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  describe('TypeScript type-only imports', () => {
    const STEP_SOURCE = `export async function doStep() {
  'use step';
  return 1;
}
export interface StepResult {
  value: number;
}
`;

    const typeOnlyCases: Array<[string, string]> = [
      [
        'typeof import() in a type alias',
        `export type StepModule = typeof import('./step');\n`,
      ],
      [
        'import() in a type annotation',
        `export let result: import('./step').StepResult | undefined;\n`,
      ],
      [
        'import type with named specifiers',
        `import type { StepResult } from './step';\nexport let result: StepResult | undefined;\n`,
      ],
      [
        'import type with a namespace',
        `import type * as step from './step';\nexport let mod: typeof step | undefined;\n`,
      ],
      [
        'import with only inline type specifiers',
        `import { type StepResult, type doStep } from './step';\nexport let result: StepResult | undefined;\nexport let fn: typeof doStep | undefined;\n`,
      ],
      ['export type re-export', `export type { StepResult } from './step';\n`],
      [
        'export with only inline type specifiers',
        `export { type StepResult } from './step';\n`,
      ],
      ['export type star re-export', `export type * from './step';\n`],
    ];

    const runtimeCases: Array<[string, string]> = [
      [
        'a named value import',
        `import { doStep } from './step';\nvoid doStep;\n`,
      ],
      [
        'an import mixing type and value specifiers',
        `import { type StepResult, doStep } from './step';\nexport let result: StepResult | undefined;\nvoid doStep;\n`,
      ],
      ['a side-effect import', `import './step';\n`],
      [
        'a dynamic import',
        `export async function load() {\n  return await import('./step');\n}\n`,
      ],
      ['a require call', `const step = require('./step');\nvoid step;\n`],
      [
        'a module.require call next to type-only syntax',
        `export type StepModule = typeof import('./step');\nconst step = module.require('./step');\nvoid step;\n`,
      ],
      ['a named re-export', `export { doStep } from './step';\n`],
      ['a star re-export', `export * from './step';\n`],
      [
        'a type-only and a runtime import of the same module',
        `export type StepModule = typeof import('./step');\nimport { doStep } from './step';\nvoid doStep;\n`,
      ],
    ];

    const extensions = ['.ts', '.tsx', '.mts', '.cts'];

    async function discoverStepsFrom(
      extension: string,
      importerSource: string
    ): Promise<Set<string>> {
      const entryFile = join(testRoot, 'src', `entry${extension}`);
      const stepFile = join(testRoot, 'src', 'step.ts');
      const jsxLine =
        extension === '.tsx' ? `export const view = <div>{1}</div>;\n` : '';

      writeFile(entryFile, `${importerSource}${jsxLine}`);
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );
      return discovered.discoveredSteps;
    }

    for (const extension of extensions) {
      describe(`in ${extension} files`, () => {
        it.each(typeOnlyCases)('does not follow %s', async (_, source) => {
          expect(await discoverStepsFrom(extension, source)).toEqual(new Set());
        });

        it.each(runtimeCases)('follows %s', async (_, source) => {
          expect(await discoverStepsFrom(extension, source)).toEqual(
            new Set([normalize(join(testRoot, 'src', 'step.ts'))])
          );
        });
      });
    }

    it('does not discover steps from a typeof import() next to a workflow', async () => {
      const workflowFile = join(testRoot, 'src', 'workflow.ts');
      const stepFile = join(testRoot, 'src', 'unused-step.ts');

      writeFile(
        workflowFile,
        `export type StepModule = typeof import('./unused-step');
export async function example() {
  'use workflow';
  return 'ok';
}
`
      );
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [workflowFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(workflowFile)])
      );
      expect(discovered.discoveredSteps).toEqual(new Set());
    });

    it('does not follow type-only imports in files with decorators', async () => {
      const source = `import type { StepResult } from './step';
function tracked() {
  return (target: unknown) => target;
}
@tracked()
export class Service {
  result: StepResult | undefined;
}
`;
      expect(await discoverStepsFrom('.ts', source)).toEqual(new Set());
    });

    it('follows an import added after a type-only import was discovered', async () => {
      const typeOnlySource = `import type { StepResult } from './step';\nexport let result: StepResult | undefined;\n`;
      expect(await discoverStepsFrom('.ts', typeOnlySource)).toEqual(new Set());

      const runtimeSource = `import type { StepResult } from './step';\nimport { doStep } from './step';\nexport let result: StepResult | undefined;\nvoid doStep;\n`;
      expect(await discoverStepsFrom('.ts', runtimeSource)).toEqual(
        new Set([normalize(join(testRoot, 'src', 'step.ts'))])
      );
    });

    it('still follows imports in .js files', async () => {
      const entryFile = join(testRoot, 'src', 'entry.js');
      const stepFile = join(testRoot, 'src', 'step.ts');

      writeFile(
        entryFile,
        `export async function load() {\n  return await import('./step');\n}\n`
      );
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSteps).toEqual(
        new Set([normalize(stepFile)])
      );
    });

    it('still follows imports in TypeScript files that fail to parse', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const stepFile = join(testRoot, 'src', 'step.ts');

      writeFile(entryFile, `import { doStep } from './step';\nconst = ;\n`);
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSteps).toEqual(
        new Set([normalize(stepFile)])
      );
    });
  });

  it('relativizes nested package step registration imports', () => {
    const routeDir = join(testRoot, 'app', '.well-known', 'workflow', 'v1');
    const directPackageFile = join(
      testRoot,
      'node_modules',
      'direct-pkg',
      'step.js'
    );
    const nestedPackageFile = join(
      testRoot,
      'node_modules',
      'parent-pkg',
      'node_modules',
      'nested-pkg',
      'step.js'
    );

    writeFile(
      join(testRoot, 'package.json'),
      JSON.stringify({
        dependencies: {
          'direct-pkg': '1.0.0',
        },
      })
    );
    writeFile(
      join(testRoot, 'node_modules', 'direct-pkg', 'package.json'),
      JSON.stringify({
        name: 'direct-pkg',
        version: '1.0.0',
        exports: {
          './step': './step.js',
        },
      })
    );
    writeFile(directPackageFile, `export const step = true;\n`);
    writeFile(
      join(
        testRoot,
        'node_modules',
        'parent-pkg',
        'node_modules',
        'nested-pkg',
        'package.json'
      ),
      JSON.stringify({
        name: 'nested-pkg',
        version: '1.0.0',
        exports: {
          './step': './step.js',
        },
      })
    );
    writeFile(nestedPackageFile, `export const step = true;\n`);

    const builder = createBuilder(testRoot);
    expect(
      builder.createRouteImportSpecifierPublic(directPackageFile, routeDir)
    ).toBe('direct-pkg/step');
    expect(
      builder.createRouteImportSpecifierPublic(nestedPackageFile, routeDir)
    ).toBe(
      '../../../../node_modules/parent-pkg/node_modules/nested-pkg/step.js'
    );
  });
});
