import { describe, expect, test, vi } from 'vitest';
import {
  classifyRebuild,
  createFileChangeScheduler,
  createSourceSnapshotFromSource,
  extractImportSignature,
  type FileChanges,
  pinBaselinesAcrossFullRebuild,
  type SourceSnapshot,
  stripCommentsFromSource,
} from './watch-rebuild.js';

const detectWorkflowPatterns = (source: string) => ({
  hasDirective:
    source.includes("'use workflow'") ||
    source.includes('"use workflow"') ||
    source.includes("'use step'") ||
    source.includes('"use step"'),
  hasSerde: /Symbol\.for\(['"]workflow-(?:serialize|deserialize)['"]\)/.test(
    source
  ),
});

describe('watch-rebuild source snapshots', () => {
  test('ignores imports inside line and block comments', () => {
    const source = stripCommentsFromSource(`
import * as active from './workflows/active';
// import * as commentedLine from './workflows/commented-line';
/*
import * as commentedBlock from './workflows/commented-block';
*/
`);

    expect(extractImportSignature(source)).toBe('./workflows/active');
  });

  test('does not treat regex literals as comments', () => {
    const source = stripCommentsFromSource(`
const commentStartChars = /[/*]/;
const protocol = /https?:\\/\\//;
import * as active from './workflows/active';
`);

    expect(extractImportSignature(source)).toBe('./workflows/active');
  });

  test('ignores workflow definitions inside comments', () => {
    const snapshot = createSourceSnapshotFromSource(
      `
// export async function commentedWorkflow() { 'use workflow'; }
/*
export async function commentedStep() { 'use step'; }
*/
export async function realWorkflow() {
  'use workflow';
}
`,
      detectWorkflowPatterns
    );

    expect(snapshot.definitionSignature).toBe('workflow:realWorkflow');
    expect(snapshot.hasDirective).toBe(true);
  });

  test('commenting out a registry import requires full rediscovery', async () => {
    const registryFile = '/app/_workflows.ts';
    const workflowFile = '/app/workflows/1_simple.ts';
    const pageFile = '/app/app/page.tsx';
    const initialRegistrySource = `import * as workflow_1_simple from './workflows/1_simple';

export const allWorkflows = {
  'workflows/1_simple.ts': workflow_1_simple,
} as const;
`;
    const sources = new Map<string, string>([
      [registryFile, initialRegistrySource],
    ]);
    const sourceSnapshots = new Map<string, SourceSnapshot>([
      [
        registryFile,
        createSourceSnapshotFromSource(
          initialRegistrySource,
          detectWorkflowPatterns
        ),
      ],
    ]);

    sources.set(
      registryFile,
      `// import * as workflow_1_simple from './workflows/1_simple';

export const allWorkflows = {
  'workflows/1_simple.ts': workflow_1_simple,
} as const;
`
    );

    await expect(
      classifyRebuild({
        discoveredEntries: {
          discoveredSteps: new Set(),
          discoveredWorkflows: new Set([workflowFile]),
          discoveredSerdeFiles: new Set(),
          discoveredFiles: new Set([pageFile, registryFile, workflowFile]),
        },
        fileChanges: {
          addedFiles: [],
          modifiedFiles: [registryFile],
          removedFiles: [],
        },
        inputFiles: [pageFile],
        parentHasChild: () => false,
        readSnapshot: async (file) =>
          createSourceSnapshotFromSource(
            sources.get(file) ?? '',
            detectWorkflowPatterns
          ),
        sourceSnapshots,
      })
    ).resolves.toEqual({ kind: 'full' });
  });

  test('modified registry import without previous snapshot requires full rediscovery', async () => {
    const registryFile = '/app/_workflows.ts';
    const stepFile = '/app/workflows/dev-test-step-change.ts';
    const registrySource = `import './workflows/dev-test-step-change';

export const allWorkflows = {} as const;
`;
    const sources = new Map<string, string>([[registryFile, registrySource]]);

    await expect(
      classifyRebuild({
        discoveredEntries: {
          discoveredSteps: new Set(),
          discoveredWorkflows: new Set(),
          discoveredSerdeFiles: new Set(),
          discoveredFiles: new Set([registryFile]),
        },
        fileChanges: {
          addedFiles: [stepFile],
          modifiedFiles: [registryFile],
          removedFiles: [],
        },
        inputFiles: [registryFile],
        parentHasChild: () => false,
        readSnapshot: async (file) =>
          createSourceSnapshotFromSource(
            sources.get(file) ?? '',
            detectWorkflowPatterns
          ),
        sourceSnapshots: new Map(),
      })
    ).resolves.toEqual({ kind: 'full' });
  });

  test('an edit landing during a full rebuild is not absorbed into the baseline', async () => {
    // Reproduces the flow-route HMR race: a step definition is added to an
    // already-discovered step file while a full rebuild is in flight. The
    // post-rebuild baseline refresh reads the file from disk (post-edit), so
    // without reconciliation the queued watcher event diffs the edit against
    // itself and classifies as a no-op — the added step never reaches the
    // manifest.
    const stepFile = '/app/workflows/hmr-fuzz-step.ts';
    const pageFile = '/app/app/page.tsx';
    const preBuildSource = `export async function hmrFuzzStep() {
  'use step';
  return 'step-value';
}
`;
    const postEditSource = `export async function hmrFuzzStep() {
  'use step';
  return 'step-value';
}

export async function hmrFuzzAddedStep() {
  'use step';
  return 'added-step';
}
`;
    const discoveredEntries = {
      discoveredSteps: new Set([stepFile]),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
      discoveredFiles: new Set([pageFile, stepFile]),
    };
    const sources = new Map<string, string>([
      [stepFile, preBuildSource],
      [pageFile, ''],
    ]);
    const readSnapshot = async (file: string) =>
      createSourceSnapshotFromSource(
        sources.get(file) ?? '',
        detectWorkflowPatterns
      );

    const sourceSnapshots = new Map<string, SourceSnapshot>();

    // Full rebuild: the helper captures what the build reads before invoking
    // the rebuild; the edit lands mid-rebuild and the post-rebuild refresh
    // reads it from disk.
    await pinBaselinesAcrossFullRebuild({
      discoveredEntries,
      inputFiles: [pageFile],
      readSnapshot,
      sourceSnapshots,
      rebuild: async () => {
        sources.set(stepFile, postEditSource);
        sourceSnapshots.set(stepFile, await readSnapshot(stepFile));
        sourceSnapshots.set(pageFile, await readSnapshot(pageFile));
      },
    });

    // The queued watcher event for the edit must still trigger a rebuild.
    await expect(
      classifyRebuild({
        discoveredEntries,
        fileChanges: {
          addedFiles: [],
          modifiedFiles: [stepFile],
          removedFiles: [],
        },
        inputFiles: [pageFile],
        parentHasChild: () => false,
        readSnapshot,
        sourceSnapshots,
      })
    ).resolves.toEqual({ kind: 'full' });
  });

  test('a duplicate watcher event landing during a full rebuild stays a no-op', async () => {
    // Watchers routinely emit several events for one edit, and the edit that
    // triggered a full rebuild is itself a source of such stragglers landing
    // mid-rebuild. The straggler carries the same content the rebuild
    // consumed, so it must diff equal against the pinned pre-build baseline
    // and classify as 'none' — evicting the baseline instead cascades into
    // back-to-back full rebuilds.
    const stepFile = '/app/workflows/hmr-fuzz-step.ts';
    const pageFile = '/app/app/page.tsx';
    const source = `export async function hmrFuzzStep() {
  'use step';
  return 'step-value';
}
`;
    const discoveredEntries = {
      discoveredSteps: new Set([stepFile]),
      discoveredWorkflows: new Set<string>(),
      discoveredSerdeFiles: new Set<string>(),
      discoveredFiles: new Set([pageFile, stepFile]),
    };
    const sources = new Map<string, string>([
      [stepFile, source],
      [pageFile, ''],
    ]);
    const readSnapshot = async (file: string) =>
      createSourceSnapshotFromSource(
        sources.get(file) ?? '',
        detectWorkflowPatterns
      );

    // Full rebuild (triggered by the edit that wrote `source`): the helper's
    // capture reads that same content before the rebuild, and the refresh
    // reads it again after.
    const sourceSnapshots = new Map<string, SourceSnapshot>();
    await pinBaselinesAcrossFullRebuild({
      discoveredEntries,
      inputFiles: [pageFile],
      readSnapshot,
      sourceSnapshots,
      rebuild: async () => {
        sourceSnapshots.set(stepFile, await readSnapshot(stepFile));
        sourceSnapshots.set(pageFile, await readSnapshot(pageFile));
      },
    });

    // The baseline survives (pinned, not evicted), so the queued duplicate
    // classifies as a no-op instead of another full rebuild.
    expect(sourceSnapshots.has(stepFile)).toBe(true);
    const decision = await classifyRebuild({
      discoveredEntries,
      fileChanges: {
        addedFiles: [],
        modifiedFiles: [stepFile],
        removedFiles: [],
      },
      inputFiles: [pageFile],
      parentHasChild: () => false,
      readSnapshot,
      sourceSnapshots,
    });
    expect(decision.kind).toBe('none');
  });

  test('a file created mid-rebuild that the build missed still forces a follow-up rebuild', async () => {
    // A file the rebuild never discovered has no baseline after the
    // post-rebuild refresh either, so its queued add event classifies
    // conservatively — no eviction machinery required.
    const stepFile = '/app/workflows/newly-created-step.ts';
    const pageFile = '/app/app/page.tsx';
    const source = `export async function newStep() {
  'use step';
  return 'new-step';
}
`;
    const sources = new Map<string, string>([
      [stepFile, source],
      [pageFile, ''],
    ]);
    const readSnapshot = async (file: string) =>
      createSourceSnapshotFromSource(
        sources.get(file) ?? '',
        detectWorkflowPatterns
      );

    // The build that just finished never saw stepFile: it is in neither the
    // discovered entries nor the refreshed baseline.
    const sourceSnapshots = new Map<string, SourceSnapshot>();
    await pinBaselinesAcrossFullRebuild({
      discoveredEntries: {
        discoveredSteps: new Set<string>(),
        discoveredWorkflows: new Set<string>(),
        discoveredSerdeFiles: new Set<string>(),
        discoveredFiles: new Set([pageFile]),
      },
      inputFiles: [pageFile],
      readSnapshot,
      sourceSnapshots,
      rebuild: async () => {
        sourceSnapshots.set(pageFile, await readSnapshot(pageFile));
      },
    });

    await expect(
      classifyRebuild({
        discoveredEntries: {
          discoveredSteps: new Set<string>(),
          discoveredWorkflows: new Set<string>(),
          discoveredSerdeFiles: new Set<string>(),
          discoveredFiles: new Set([pageFile]),
        },
        fileChanges: {
          addedFiles: [stepFile],
          modifiedFiles: [],
          removedFiles: [],
        },
        inputFiles: [pageFile],
        parentHasChild: () => false,
        readSnapshot,
        sourceSnapshots,
      })
    ).resolves.toEqual({ kind: 'full' });
  });

  test('ignores stale add events for already snapshotted files', async () => {
    const stepFile = '/app/workflows/hmr-fuzz-step.ts';
    const pageFile = '/app/app/page.tsx';
    const stepSource = `export async function hmrFuzzStep() {
  'use step';
  return 'step-value';
}
`;
    const sourceSnapshots = new Map<string, SourceSnapshot>([
      [
        stepFile,
        createSourceSnapshotFromSource(stepSource, detectWorkflowPatterns),
      ],
    ]);

    const decision = await classifyRebuild({
      discoveredEntries: {
        discoveredSteps: new Set([stepFile]),
        discoveredWorkflows: new Set(),
        discoveredSerdeFiles: new Set(),
        discoveredFiles: new Set([pageFile, stepFile]),
      },
      fileChanges: {
        addedFiles: [stepFile],
        modifiedFiles: [],
        removedFiles: [],
      },
      inputFiles: [pageFile],
      parentHasChild: () => false,
      readSnapshot: async () =>
        createSourceSnapshotFromSource(stepSource, detectWorkflowPatterns),
      sourceSnapshots,
    });

    expect(decision.kind).toBe('none');
  });
});

describe('watch-rebuild entrypoint creation', () => {
  const pageFile = '/app/app/page.tsx';
  const workflowFile = '/app/workflows/order.ts';
  const newPageFile = '/app/app/reports/page.tsx';

  // A page that declares nothing itself, but pulls a workflow into reach for
  // the first time. Only rediscovery can see that.
  const newPageSource = `import { order } from '../../workflows/order';

export default function Page() {
  return order;
}
`;

  const discoveredEntries = {
    discoveredSteps: new Set<string>(),
    discoveredWorkflows: new Set([workflowFile]),
    discoveredSerdeFiles: new Set<string>(),
    discoveredFiles: new Set([pageFile, workflowFile]),
  };

  const classifyAddedFile = (
    file: string,
    forcesRediscovery?: (candidate: string) => boolean
  ) =>
    classifyRebuild({
      discoveredEntries,
      fileChanges: { addedFiles: [file], modifiedFiles: [], removedFiles: [] },
      inputFiles: [pageFile],
      forcesRediscovery,
      parentHasChild: () => false,
      readSnapshot: async () =>
        createSourceSnapshotFromSource(newPageSource, detectWorkflowPatterns),
      sourceSnapshots: new Map<string, SourceSnapshot>(),
    });

  test('a new framework entrypoint forces rediscovery', async () => {
    const decision = await classifyAddedFile(
      newPageFile,
      (candidate) => candidate === newPageFile
    );

    expect(decision.kind).toBe('full');
  });

  test('a new file that is not an entrypoint and declares nothing is ignored', async () => {
    const decision = await classifyAddedFile(
      '/app/app/reports/chart.tsx',
      () => false
    );

    expect(decision.kind).toBe('none');
  });

  test('entrypoint detection is opt-in', async () => {
    const decision = await classifyAddedFile(newPageFile);

    expect(decision.kind).toBe('none');
  });
});

describe('watch-rebuild file change scheduler', () => {
  const added = (file: string): FileChanges => ({
    addedFiles: [file],
    modifiedFiles: [],
    removedFiles: [],
  });
  const modified = (file: string): FileChanges => ({
    addedFiles: [],
    modifiedFiles: [file],
    removedFiles: [],
  });

  const setup = () => {
    const batches: FileChanges[] = [];
    let release: () => void = () => {};
    let blocked = false;
    const processChanges = vi.fn(async (fileChanges: FileChanges) => {
      batches.push(fileChanges);
      if (blocked) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    });
    const onError = vi.fn();
    const scheduler = createFileChangeScheduler({
      delayMs: 10,
      processChanges,
      onError,
    });
    return {
      batches,
      processChanges,
      onError,
      scheduler,
      block: () => {
        blocked = true;
      },
      unblock: () => {
        blocked = false;
        release();
      },
    };
  };

  test('merges changes that arrive within the delay into one batch', async () => {
    const { batches, processChanges, scheduler } = setup();

    scheduler.schedule(added('/app/a.ts'));
    scheduler.schedule(modified('/app/b.ts'));

    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledOnce());
    expect(batches[0]).toEqual({
      addedFiles: ['/app/a.ts'],
      modifiedFiles: ['/app/b.ts'],
      removedFiles: [],
    });
  });

  test('merges every batch that arrives while a rebuild runs into one follow-up', async () => {
    const { batches, processChanges, scheduler, block, unblock } = setup();

    block();
    scheduler.schedule(added('/app/first.ts'));
    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledOnce());

    // Each edit lands in its own collection window, as separate saves would.
    const files = Array.from({ length: 10 }, (_, i) => `/app/later${i}.ts`);
    for (const file of files) {
      scheduler.schedule(added(file));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    unblock();

    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(processChanges).toHaveBeenCalledTimes(2);
    expect(batches[1].addedFiles).toEqual(files);
  });

  test('queues one more batch for a change made after the follow-up started', async () => {
    const { batches, processChanges, scheduler, block, unblock } = setup();

    block();
    scheduler.schedule(added('/app/first.ts'));
    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledOnce());
    scheduler.schedule(added('/app/second.ts'));
    unblock();
    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledTimes(2));

    scheduler.schedule(added('/app/third.ts'));

    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledTimes(3));
    expect(batches.map((batch) => batch.addedFiles)).toEqual([
      ['/app/first.ts'],
      ['/app/second.ts'],
      ['/app/third.ts'],
    ]);
  });

  test('keeps processing after a batch fails', async () => {
    const { processChanges, onError, scheduler } = setup();
    const failure = new Error('rebuild failed');
    processChanges.mockRejectedValueOnce(failure);

    scheduler.schedule(added('/app/a.ts'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(failure));
    scheduler.schedule(added('/app/b.ts'));

    await vi.waitFor(() => expect(processChanges).toHaveBeenCalledTimes(2));
  });
});
