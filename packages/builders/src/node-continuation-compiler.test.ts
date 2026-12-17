import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  CompilerModule,
  NodeContinuationReport,
  NodeContinuationRequest,
} from './node-continuation-compiler.js';

// The compiler is built into dist/ by `pnpm build`; the tests run from src/.
const wasm = new URL('../dist/continuation-compiler.wasm', import.meta.url);
const { compiler } = vi.hoisted(() => ({
  compiler: { module: undefined as CompilerModule | undefined },
}));

vi.mock('./node-continuation-compiler.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./node-continuation-compiler.js')>();
  return {
    ...actual,
    compileNodeContinuation: (request: NodeContinuationRequest) =>
      actual.compileNodeContinuation(request, compiler.module),
  };
});

import {
  compileNodeContinuation,
  loadModule,
} from './node-continuation-compiler.js';
import { createSwcPlugin } from './swc-esbuild-plugin.js';

const conversation = `
import { createHook } from 'workflow';

export async function conversation(id: string) {
  'use workflow';
  const history: string[] = [];
  using inbox = createHook<{ text: string }>({ token: id });
  for await (const payload of inbox) {
    if (payload.text === 'bye') break;
    history.push(await answer(payload.text));
  }
  return history;
}

async function answer(text: string) {
  'use step';
  return 'Reply to ' + text;
}
`;

const labeledBreak = `
export async function poll(limit: number) {
  'use workflow';
  outer: for (;;) {
    for (let i = 0; i < limit; i++) {
      if (await check(i)) break outer;
    }
  }
}

async function check(i: number) {
  'use step';
  return i > 2;
}
`;

beforeAll(async () => {
  compiler.module = await loadModule(wasm);
});

describe('compileNodeContinuation', () => {
  it('attaches a companion that dispatches steps by SWC step ID', async () => {
    const result = await compileNodeContinuation({
      source: conversation,
      filename: 'workflows/conversation.ts',
      workflow: 'conversation',
      stepIds: { answer: 'step//./workflows/conversation//answer' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toContain(
      "conversation[Symbol.for('workflow.experimental.nodeContinuation')]"
    );
    expect(result.code).toContain(
      '["answer"]: "step//./workflows/conversation//answer"'
    );
    // TypeScript is stripped before lowering.
    expect(result.code).not.toContain('history: string[]');
  });

  it('returns the reason for a workflow it does not support', async () => {
    const result = await compileNodeContinuation({
      source: labeledBreak,
      filename: 'workflows/poll.ts',
      workflow: 'poll',
      stepIds: { check: 'step//./workflows/poll//check' },
    });
    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining('unsupported suspension'),
    });
  });

  it('compiles closures, mutable captures, local classes, and Saga rollbacks', async () => {
    const saga = `
      class Tracker {
        items: string[] = [];
        add(v: string) { this.items.push(v); }
      }
      async function reserve(id: string) { 'use step'; return 'r_' + id; }
      async function release(id: string) { 'use step'; return id; }
      export async function saga(id: string) {
        'use workflow';
        let count = 0;
        const inc = () => ++count;
        const tracker = new Tracker();
        const compensations: Array<() => Promise<unknown>> = [];
        try {
          const r = await reserve(id);
          inc();
          tracker.add(r);
          compensations.push(() => release(r));
          return { count, items: tracker.items };
        } catch {
          for (const comp of compensations.reverse()) {
            await comp();
          }
          return { count, rolledBack: true };
        }
      }
    `;
    const result = await compileNodeContinuation({
      source: saga,
      filename: 'workflows/saga.ts',
      workflow: 'saga',
      stepIds: {
        reserve: 'step//./workflows/saga//reserve',
        release: 'step//./workflows/saga//release',
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toContain('nodeContinuationClosure');
    expect(result.code).toContain('classes: { ["Tracker"]: Tracker }');
  });

  it('returns the reason for a workflow name that is not in the file', async () => {
    const result = await compileNodeContinuation({
      source: conversation,
      filename: 'workflows/conversation.ts',
      workflow: 'missing',
      stepIds: {},
    });
    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining('unknown workflow missing'),
    });
  });

  it('fails the build with the path when the compiler is missing', async () => {
    await expect(
      loadModule(new URL('./missing-compiler.wasm', import.meta.url))
    ).rejects.toThrow(/Node continuation compiler is missing/);
  });
});

describe('createSwcPlugin with nodeContinuations', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'workflow-continuations-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, contents: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }

  // Like the builder's workflow bundle, the entry is a virtual module that
  // imports each workflow file.
  async function bundle(files: string[], report?: NodeContinuationReport) {
    const result = await esbuild.build({
      stdin: {
        contents: files.map((file) => `import './${file}';`).join('\n'),
        resolveDir: root,
        sourcefile: 'virtual-entry.js',
        loader: 'js',
      },
      absWorkingDir: root,
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'neutral',
      external: ['workflow'],
      plugins: [
        createSwcPlugin({
          mode: 'workflow',
          projectRoot: root,
          nodeContinuations: report,
        }),
      ],
    });
    return result.outputFiles[0].text;
  }

  it('compiles supported workflows and records why others replay', async () => {
    write('workflows/conversation.ts', conversation);
    write('workflows/poll.ts', labeledBreak);
    const report: NodeContinuationReport = new Map();
    const code = await bundle(
      ['workflows/conversation.ts', 'workflows/poll.ts'],
      report
    );

    expect(code).toContain('workflow.experimental.nodeContinuation');
    expect(code).toContain('step//./workflows/conversation//answer');
    // The workflow that replays is still in the bundle, without a companion.
    expect(code).toContain('workflow//./workflows/poll//poll');
    expect(code).not.toContain(
      "poll[Symbol.for('workflow.experimental.nodeContinuation')]"
    );
    expect(Object.fromEntries(report)).toEqual({
      'workflows/conversation.ts#conversation': {
        filename: 'workflows/conversation.ts',
        workflow: 'conversation',
      },
      'workflows/poll.ts#poll': {
        filename: 'workflows/poll.ts',
        workflow: 'poll',
        reason: expect.stringContaining('unsupported suspension'),
      },
    });
  });

  it('leaves the bundle alone without the setting', async () => {
    write('workflows/conversation.ts', conversation);
    const code = await bundle(['workflows/conversation.ts']);
    expect(code).toContain('workflow//./workflows/conversation//conversation');
    expect(code).not.toContain('workflow.experimental.nodeContinuation');
  });
});
