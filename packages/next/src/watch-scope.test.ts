import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import Watchpack from 'watchpack';
import { createWatchScope } from './watch-scope.js';

const toPosix = (pathname: string) => pathname.replace(/\\/g, '/');
/**
 * Compare paths the way the filesystem does. Watchpack builds event paths with
 * `path.join`, which on Windows mixes in backslashes and preserves whatever
 * casing the caller used, so raw string equality is not a path comparison
 * there.
 */
const canonical = (pathname: string) =>
  process.platform === 'win32'
    ? toPosix(pathname).toLowerCase()
    : toPosix(pathname);
const pageExtensions = ['tsx', 'ts', 'jsx', 'js'];

describe('createWatchScope', () => {
  let root: string;

  const p = (...segments: string[]) => canonical(join(root, ...segments));

  const write = (relPath: string, content = '') => {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return canonical(abs);
  };

  // `createWatchScope` answers in the platform's own path form, which is what
  // the watcher needs; compare in the canonical form the rest of the suite uses.
  const scope = ({
    relevantFiles = [] as string[],
    unresolvedImports = [] as string[],
    isIgnored = () => false,
  }: {
    relevantFiles?: string[];
    unresolvedImports?: string[];
    isIgnored?: (path: string) => boolean;
  } = {}) => {
    const result = createWatchScope({
      workingDir: root,
      relevantFiles,
      unresolvedImports,
      pageExtensions,
      isIgnored,
    });
    return {
      files: result.files.map(canonical),
      directories: result.directories.map(canonical),
      missing: result.missing.map(canonical),
    };
  };

  beforeEach(() => {
    root = canonical(mkdtempSync(join(tmpdir(), 'wf-watch-scope-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('tracks every module the build reached, wherever it lives', () => {
    const page = write('app/page.tsx');
    const workflow = write('workflows/order.ts');
    const shared = write('../shared/src/step.ts');

    expect(scope({ relevantFiles: [page, workflow, shared] }).files).toEqual(
      [page, shared, workflow].sort()
    );
  });

  test('does not track a sibling directory the app never imports', () => {
    write('app/page.tsx');
    write('unimported/flow.ts', "'use workflow';");

    const { files, directories } = scope({
      relevantFiles: [p('app/page.tsx')],
    });

    expect(files).not.toContain(p('unimported/flow.ts'));
    expect(directories).not.toContain(p('unimported'));
  });

  test('follows only the route roots that exist', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    mkdirSync(join(root, 'src/pages'), { recursive: true });

    expect(scope().directories).toEqual([p('app'), p('src/pages')]);
  });

  test('follows the directories the graph already lives in', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    const page = write('app/page.tsx');
    const workflow = write('workflows/order.ts');

    // `workflows/` is where an `import './helpers'` that is already written
    // would be satisfied, so a file appearing there has to be noticed.
    expect(scope({ relevantFiles: [page, workflow] }).directories).toEqual([
      p('app'),
      p('workflows'),
    ]);
  });

  test('does not follow a route root twice through a graph file inside it', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    const nested = write('app/reports/page.tsx');

    expect(scope({ relevantFiles: [nested] }).directories).toEqual([p('app')]);
  });

  test('does not follow the root entrypoint directories', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    const instrumentation = write('instrumentation.ts');
    const srcModule = write('src/mdx-components.tsx');

    // Recursing these would pull in the whole source tree; they are reached
    // through `files`/`missing` instead.
    const { directories, files } = scope({
      relevantFiles: [instrumentation, srcModule],
    });
    expect(directories).toEqual([p('app')]);
    expect(files).toEqual([instrumentation, srcModule].sort());
  });

  test('does not follow a directory above the app', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    const outside = write('../outside/shared.ts');

    expect(scope({ relevantFiles: [outside] }).directories).toEqual(
      [p('app'), canonical(join(root, '../outside'))].sort()
    );
  });

  test('drops ignored paths from every part of the scope', () => {
    mkdirSync(join(root, 'app'), { recursive: true });
    const page = write('app/page.tsx');
    const vendored = write('node_modules/pkg/index.js');

    const { files, directories, missing } = scope({
      relevantFiles: [page, vendored],
      isIgnored: (path) =>
        path.includes('/node_modules/') || path.endsWith('/middleware.ts'),
    });

    expect(files).toEqual([page]);
    expect(directories).toEqual([p('app')]);
    expect(missing).not.toContain(p('middleware.ts'));
  });

  test('waits for root entrypoints that do not exist yet', () => {
    const { missing } = scope();

    expect(missing).toContain(p('middleware.ts'));
    expect(missing).toContain(p('instrumentation.ts'));
    expect(missing).toContain(p('proxy.js'));
    expect(missing).toContain(p('mdx-components.tsx'));
    // `src` does not exist, so nothing should attach to a missing parent.
    expect(missing.some((file) => file.startsWith(p('src/')))).toBe(false);
  });

  test('covers src/ root entrypoints once the directory exists', () => {
    mkdirSync(join(root, 'src'), { recursive: true });

    expect(scope().missing).toContain(p('src/middleware.ts'));
  });

  test('waits for the targets of unresolved imports, without following their directories', () => {
    const page = write('app/page.tsx');
    const target = p('lib/billing/workflow.ts');

    const result = scope({
      relevantFiles: [page],
      unresolvedImports: [target, p('node_modules/pkg/index.ts')],
      isIgnored: (path) => path.includes('/node_modules/'),
    });

    expect(result.missing).toContain(target);
    expect(result.missing).not.toContain(p('node_modules/pkg/index.ts'));
    expect(result.directories).not.toContain(p('lib'));
    expect(result.directories).not.toContain(p('lib/billing'));
  });

  test('never lists a root entrypoint as both tracked and missing', () => {
    const middleware = write('middleware.ts');

    const { files, missing } = scope({ relevantFiles: [middleware] });

    expect(files).toContain(middleware);
    expect(missing).not.toContain(middleware);
  });
});

/**
 * The scope is only half of the fix: it has to be handed to a watcher that
 * never opens an OS watch on a regular file. On macOS libuv routes a directory
 * watch through FSEvents but falls back to kqueue for a file, holding one
 * descriptor per watched file, which is what exhausted the per-process limit.
 *
 * These drive a live watcher over a temp tree, on every platform: Windows is
 * where a separator mismatch between the paths handed to the watcher and the
 * ones its own scan records silently costs every event, so it is the platform
 * this coverage is most worth running on.
 */
// Watchpack is CommonJS and calls `require('fs').watch`, so the recording hook
// goes on the CJS module object rather than through `vi.spyOn`, which cannot
// redefine a property on an ESM namespace.
const nodeFs = createRequire(import.meta.url)('node:fs') as {
  watch: typeof import('node:fs').watch;
};

describe('watching a scope', () => {
  let root: string;
  let watcher: Watchpack | undefined;
  let restoreWatch: (() => void) | undefined;

  const recordWatchTargets = () => {
    const targets: string[] = [];
    const original = nodeFs.watch;
    nodeFs.watch = ((path: string, ...rest: unknown[]) => {
      targets.push(String(path));
      return (original as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof nodeFs.watch;
    restoreWatch = () => {
      nodeFs.watch = original;
    };
    return targets;
  };

  const p = (...segments: string[]) => canonical(join(root, ...segments));

  const write = (relPath: string, content = 'export const value = 1;\n') => {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return canonical(abs);
  };

  beforeEach(() => {
    root = canonical(mkdtempSync(join(tmpdir(), 'wf-watch-scope-fs-')));
    changes.length = 0;
    removals.length = 0;
  });

  afterEach(() => {
    watcher?.close();
    watcher = undefined;
    restoreWatch?.();
    restoreWatch = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  const changes: string[] = [];
  const removals: string[] = [];

  const buildScope = (relevantFiles: string[], unresolvedImports: string[]) =>
    createWatchScope({
      workingDir: root,
      relevantFiles,
      unresolvedImports,
      pageExtensions,
      isIgnored: (path) => path.includes('/node_modules/'),
    });

  const startWatching = (
    relevantFiles: string[],
    startTime: number = Date.now(),
    unresolvedImports: string[] = []
  ) => {
    const scope = buildScope(relevantFiles, unresolvedImports);

    if (!watcher) {
      watcher = new Watchpack({ followSymlinks: false });
      watcher.on('change', (file, mtime) => {
        (mtime === null ? removals : changes).push(canonical(file));
      });
      watcher.on('remove', (file) => removals.push(canonical(file)));
    }
    watcher.watch({ ...scope, startTime });

    // The watcher gets the scope as-is (native paths); assertions compare in
    // the canonical form the rest of the suite uses.
    return {
      changes,
      removals,
      scope: {
        files: scope.files.map(canonical),
        directories: scope.directories.map(canonical),
        missing: scope.missing.map(canonical),
      },
    };
  };

  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (predicate()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };

  /**
   * Resolves once the watcher has finished attaching: every directory it
   * reached has completed its first scan, including the ancestors it falls
   * back to for a directory that does not exist yet.
   *
   * A dev server applies a scope at the end of a build, so an edit made after
   * that build finds the watcher in this state. A directory created while the
   * attach is still in flight is a different case, and one Watchpack does not
   * handle reliably: a scan requested while another is running is dropped, so
   * when the directory appears before its first scan has returned, that scan's
   * result is discarded and the rescan never runs. On a platform whose watch of
   * the new directory reports only what happens after it is opened (Windows,
   * Linux), nothing then reports the files already inside it; FSEvents replays
   * their creation on macOS.
   */
  const watcherAttached = async () => {
    // The watchers for a missing directory's ancestors are created on the tick
    // after `watch()` returns, so let that run before counting them.
    await new Promise((resolve) => setImmediate(resolve));
    return waitFor(() =>
      [...(watcher?.watcherManager.directoryWatchers.values() ?? [])].every(
        // Compared with `false` so that a Watchpack release without the field
        // fails the wait instead of passing it straight away.
        (directoryWatcher) => directoryWatcher.initialScan === false
      )
    );
  };

  test('watches directories only, never the files themselves', async () => {
    write('app/page.tsx');
    write('app/dashboard/page.tsx');
    write('workflows/order.ts');

    const targets = recordWatchTargets();
    startWatching([p('app/page.tsx'), p('workflows/order.ts')]);
    // Let the recursive scan of the route root attach its nested watches.
    await waitFor(() => targets.length >= 4);

    expect(targets.length).toBeGreaterThan(0);
    expect(
      targets.filter(
        (target) => !existsSync(target) || !statSync(target).isDirectory()
      )
    ).toEqual([]);
    // The route root, its nested directory, the project root (for the
    // root-entrypoint candidates) and the directory holding the tracked module.
    expect(new Set(targets.map(canonical))).toEqual(
      new Set([root, p('app'), p('app/dashboard'), p('workflows')])
    );
  });

  test('reports edits to a tracked module outside the route roots', async () => {
    const workflow = write('workflows/order.ts');
    write('app/page.tsx');

    const { changes } = startWatching([workflow, p('app/page.tsx')]);
    write('workflows/order.ts', 'export const value = 2;\n');

    expect(await waitFor(() => changes.includes(workflow))).toBe(true);
  });

  test('reports a route created below a route root', async () => {
    write('app/page.tsx');
    const { changes } = startWatching([p('app/page.tsx')]);

    const created = write('app/reports/page.tsx');

    expect(await waitFor(() => changes.includes(created))).toBe(true);
  });

  /**
   * The case that a file-only scope misses: the import is already written, so
   * no later edit announces the module, and discovery could not resolve it when
   * the build ran. Only watching the directory the graph lives in catches it.
   */
  test('reports a module created under an import that already exists', async () => {
    const workflow = write('workflows/order.ts');
    write('app/page.tsx');

    const { changes } = startWatching([workflow, p('app/page.tsx')]);
    const created = write('workflows/late-helper.ts');

    expect(await waitFor(() => changes.includes(created))).toBe(true);
  });

  test('stays silent for a directory the app never imports', async () => {
    const workflow = write('workflows/order.ts');
    write('unimported/flow.ts');
    write('app/page.tsx');

    const { changes } = startWatching([workflow, p('app/page.tsx')]);

    write('unimported/flow.ts', 'export const value = 2;\n');
    write('workflows/order.ts', 'export const value = 2;\n');

    // The tracked edit landed second, so once it is reported the unimported
    // one has had at least as long to arrive.
    expect(await waitFor(() => changes.includes(workflow))).toBe(true);
    expect(changes).not.toContain(p('unimported/flow.ts'));
  });

  /**
   * A file only joins the scope once discovery has found it, which is after the
   * build that read it — so an edit can land while nothing is watching. The
   * `startTime` the scope attaches with is what decides whether that edit is
   * recovered, which is why the builder passes the time the build began rather
   * than the time the scope was computed.
   */
  const writeEditedDuringBuild = (relPath = 'workflows/late.ts') => {
    write('app/page.tsx');
    const late = write(relPath);
    const editedAt = Date.now();
    utimesSync(join(root, relPath), editedAt / 1000, editedAt / 1000);
    return { late, editedAt };
  };

  /**
   * How far from an edit a `startTime` is placed to be unambiguously before or
   * after it, whatever the granularity of the filesystem's timestamps.
   */
  const START_TIME_MARGIN_MS = 10_000;

  test('replays an edit that landed before the file joined the scope', async () => {
    const { late, editedAt } = writeEditedDuringBuild();
    const buildStartedAt = editedAt - START_TIME_MARGIN_MS;

    // Nothing watches `workflows/` while the build runs.
    startWatching([p('app/page.tsx')], buildStartedAt);
    expect(changes).not.toContain(late);

    // Discovery found it, so the scope widens — reaching back over the build.
    startWatching([p('app/page.tsx'), late], buildStartedAt);

    expect(await waitFor(() => changes.includes(late))).toBe(true);
  });

  test('does not replay an edit that predates the attach', async () => {
    const { late, editedAt } = writeEditedDuringBuild();

    startWatching([p('app/page.tsx'), late], editedAt + START_TIME_MARGIN_MS);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(changes).not.toContain(late);
  });

  test('reports a deleted module as a removal', async () => {
    const workflow = write('workflows/order.ts');
    const nested = write('app/reports/page.tsx');
    write('app/page.tsx');

    const { removals } = startWatching([workflow, p('app/page.tsx'), nested]);

    rmSync(join(root, 'workflows/order.ts'));
    rmSync(join(root, 'app/reports/page.tsx'));

    expect(await waitFor(() => removals.includes(workflow))).toBe(true);
    expect(await waitFor(() => removals.includes(nested))).toBe(true);
  });

  test('reports a root entrypoint that appears later', async () => {
    write('app/page.tsx');
    const { changes, scope } = startWatching([p('app/page.tsx')]);
    expect(scope.missing).toContain(p('middleware.ts'));

    const created = write('middleware.ts');

    expect(await waitFor(() => changes.includes(created))).toBe(true);
  });

  /**
   * The import is written before its target exists, in a directory that does
   * not exist either. Nothing in the graph changes when the file is created,
   * so only watching the unresolved target catches it.
   *
   * The target is written once the watcher has attached, the order a dev
   * server sees when the file is created after the build that found the import.
   */
  test('reports an unresolved import target created in a new directory', async () => {
    write('app/page.tsx');
    const target = p('lib/billing/workflow.ts');

    const { changes } = startWatching([p('app/page.tsx')], Date.now(), [
      target,
    ]);
    expect(await watcherAttached()).toBe(true);
    const created = write('lib/billing/workflow.ts');

    expect(created).toBe(target);
    expect(await waitFor(() => changes.includes(target))).toBe(true);
  });

  /**
   * The other order: the target and its directory are created while the build
   * that found the import is still running, so they exist by the time the scope
   * is applied. The attach reaches back to the start of that build and replays
   * the creation.
   */
  test('replays an unresolved import target created before the attach', async () => {
    const { late: target, editedAt } = writeEditedDuringBuild(
      'lib/billing/workflow.ts'
    );

    const { changes } = startWatching(
      [p('app/page.tsx')],
      editedAt - START_TIME_MARGIN_MS,
      [target]
    );

    expect(await waitFor(() => changes.includes(target))).toBe(true);
  });

  /**
   * A graph module is deleted while its importer is left alone. Rediscovery
   * drops it from the graph and reports it as an unresolved target instead,
   * so restoring it is still seen.
   */
  test('reports a deleted module that is restored after leaving the graph', async () => {
    write('app/page.tsx');
    const workflow = write('workflows/order.ts');
    startWatching([p('app/page.tsx'), workflow]);

    rmSync(join(root, 'workflows'), { recursive: true });
    expect(await waitFor(() => removals.includes(workflow))).toBe(true);
    startWatching([p('app/page.tsx')], Date.now(), [workflow]);
    await new Promise((resolve) => setTimeout(resolve, 200));

    write('workflows/order.ts');

    expect(await waitFor(() => changes.includes(workflow))).toBe(true);
  });
});
