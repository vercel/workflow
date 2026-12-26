import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractWorkflowGraphs } from './workflows-extractor.js';

describe('extractWorkflowGraphs', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();

    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('parses workflowCode template literals with unicode-escape identifiers', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await writeFile(
      bundlePath,
      [
        'const workflowCode = `',
        'function workflow() {',
        '  var DEBURR_MAP = new Map(Object.entries({\\\\u00C6: "Ae"}));',
        '  return DEBURR_MAP;',
        '}',
        'workflow.workflowId = "workflow//./input.js//workflow";',
        '`;',
      ].join('\n')
    );

    await expect(extractWorkflowGraphs(bundlePath)).resolves.toEqual({
      './input.js': {
        workflow: expect.objectContaining({
          workflowId: 'workflow//./input.js//workflow',
        }),
      },
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('reads the workflowCode literal from a re-bundled route without parsing the rest of it', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await writeFile(
      bundlePath,
      [
        // Not valid ECMAScript: the route around the literal is never parsed.
        'var runtime: unknown = 1;',
        'var workflowCode = `',
        'var stepOne = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input.ts//stepOne");',
        'async function testWorkflow(input) {',
        String.raw`  const label = \`step \${input}\`;`,
        '  return await stepOne(label, "\\\\u00C6");',
        '}',
        'testWorkflow.workflowId = "workflow//./input.ts//testWorkflow";',
        '`;',
      ].join('\n')
    );

    await expect(extractWorkflowGraphs(bundlePath)).resolves.toEqual({
      './input.ts': {
        testWorkflow: expect.objectContaining({
          workflowId: 'workflow//./input.ts//testWorkflow',
          graph: expect.objectContaining({
            nodes: expect.arrayContaining([
              expect.objectContaining({
                type: 'step',
                data: expect.objectContaining({
                  stepId: 'step//./input.ts//stepOne',
                }),
              }),
            ]),
          }),
        }),
      },
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('falls back to parsing the route when workflowCode is not a plain template literal', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');

    await writeFile(
      bundlePath,
      [
        'var workflowCode = "async function testWorkflow() {}\\ntestWorkflow.workflowId = \\"workflow//./input.ts//testWorkflow\\";";',
      ].join('\n')
    );

    await expect(extractWorkflowGraphs(bundlePath)).resolves.toEqual({
      './input.ts': {
        testWorkflow: expect.objectContaining({
          workflowId: 'workflow//./input.ts//testWorkflow',
        }),
      },
    });
  });

  it('extracts step nodes when step proxies include pure annotations', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');

    await writeFile(
      bundlePath,
      [
        'var stepOne = globalThis[/* @__PURE__ */ Symbol.for("WORKFLOW_USE_STEP")]("step//./input.ts//stepOne");',
        'async function testWorkflow(input) {',
        '  const output = await stepOne(input);',
        '  return output;',
        '}',
        'testWorkflow.workflowId = "workflow//./input.ts//testWorkflow";',
      ].join('\n')
    );

    await expect(extractWorkflowGraphs(bundlePath)).resolves.toEqual({
      './input.ts': {
        testWorkflow: expect.objectContaining({
          workflowId: 'workflow//./input.ts//testWorkflow',
          graph: expect.objectContaining({
            nodes: expect.arrayContaining([
              expect.objectContaining({
                type: 'step',
                data: expect.objectContaining({
                  label: 'stepOne',
                  stepId: 'step//./input.ts//stepOne',
                }),
              }),
            ]),
          }),
        }),
      },
    });
  });

  it.each([
    ['a function declaration', 'async function runHelper(input) {', '}'],
    ['a function expression', 'var runHelper = async function (input) {', '};'],
    ['an arrow function', 'var runHelper = async (input) => {', '};'],
  ])('follows step calls into a helper that is %s', async (_, open, close) => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');

    await writeFile(
      bundlePath,
      [
        'var stepOne = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input.ts//stepOne");',
        open,
        '  return await stepOne(input);',
        close,
        'async function testWorkflow(input) {',
        '  return await runHelper(input);',
        '}',
        'testWorkflow.workflowId = "workflow//./input.ts//testWorkflow";',
      ].join('\n')
    );

    const graphs = await extractWorkflowGraphs(bundlePath);
    expect(
      graphs['./input.ts'].testWorkflow.graph.nodes
        .filter((node) => node.type === 'step')
        .map((node) => node.data.stepId)
    ).toEqual(['step//./input.ts//stepOne']);
  });
  it.each([
    [
      'a workflow that calls itself',
      [
        'async function testWorkflow(input) {',
        '  const result = await stepOne(input);',
        '  if (result.retry) {',
        '    return testWorkflow({ ...input, retry: false });',
        '  }',
        '  return result;',
        '}',
      ],
    ],
    [
      'mutually recursive helpers',
      [
        'async function helperA(input) {',
        '  await stepOne(input);',
        '  if (input.more) {',
        '    return helperB(input);',
        '  }',
        '}',
        'async function helperB(input) {',
        '  return helperA(input);',
        '}',
        'async function testWorkflow(input) {',
        '  return await helperA(input);',
        '}',
      ],
    ],
  ])('stops at recursion in %s', async (_, body) => {
    tempDir = await mkdtemp(join(tmpdir(), 'workflow-builders-'));
    const bundlePath = join(tempDir, 'workflow-bundle.js');
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await writeFile(
      bundlePath,
      [
        'var stepOne = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input.ts//stepOne");',
        ...body,
        'testWorkflow.workflowId = "workflow//./input.ts//testWorkflow";',
      ].join('\n')
    );

    const graphs = await extractWorkflowGraphs(bundlePath);
    expect(consoleError).not.toHaveBeenCalled();
    expect(
      graphs['./input.ts'].testWorkflow.graph.nodes
        .filter((node) => node.type === 'step')
        .map((node) => node.data.stepId)
    ).toEqual(['step//./input.ts//stepOne']);
  });
});
