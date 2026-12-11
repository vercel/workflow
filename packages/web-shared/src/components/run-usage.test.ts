// @vitest-environment jsdom
import {
  buildRunUsage,
  formatLocalDataWrittenNote,
  type RunUsage,
  type RunUsageAggregates,
  USAGE_DOCS_URL,
  WORKFLOW_PRICING_DOCS_URL,
} from '@workflow/world';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RunUsageHeaderStats,
  type RunUsageLinkProps,
  RunUsagePage,
  RunUsagePageSkeleton,
  STORAGE_DOCS_URL,
  usageVisible,
} from './index';
import { TooltipProvider } from './ui/tooltip';

const WORKFLOW = 'workflow//./src/workflows/order//processOrder';
const STEP = 'step//./src/workflows/order//chargeCard';

/** A run's aggregates, as a World reads them from its log. */
const aggregates = (
  input: Partial<RunUsageAggregates> = {}
): RunUsageAggregates => ({
  runId: 'wrun_1',
  status: 'completed',
  workflowName: WORKFLOW,
  streamBytes: 300,
  eventGroups: [
    { eventType: 'run_created', events: 1, bytes: 400 },
    { eventType: 'run_started', events: 1, bytes: 100 },
    { eventType: 'run_completed', events: 1, bytes: 200 },
    { eventType: 'hook_created', events: 1, bytes: 50 },
    { eventType: 'hook_received', events: 1, bytes: 70 },
  ],
  hookGroups: [{ hookId: 'hook_1', token: 'approval:order-1', events: 2 }],
  stepGroups: [
    {
      stepName: STEP,
      steps: 2,
      events: 8,
      created: 2,
      started: 3,
      completed: 2,
      failed: 0,
      retries: 1,
      restarts: 1,
      bytes: 900,
    },
  ],
  ...input,
});

/** A Local World run: counted, not billed. */
const localRun = (): RunUsage => buildRunUsage(aggregates());

/** A Vercel run whose backend does not know its storage size. */
const vercelRunUnknownStorage = (): RunUsage =>
  buildRunUsage(aggregates({ billed: true, dataWritten: null }));

/** A run with nothing in its log yet. */
const emptyRun = (): RunUsage =>
  buildRunUsage(
    aggregates({
      eventGroups: [],
      hookGroups: [],
      stepGroups: [],
      streamBytes: 0,
    })
  );

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** Renders inside the tooltip provider every host's root has. */
const render = (ui: ReactElement) =>
  act(() => root.render(createElement(TooltipProvider, null, ui)));

const byTestId = (id: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allByTestId = (id: string) =>
  Array.from(container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
const links = () =>
  Array.from(container.querySelectorAll('a')).map((a) => ({
    href: a.getAttribute('href'),
    name: a.getAttribute('aria-label') ?? a.textContent,
  }));

describe('RunUsageHeaderStats', () => {
  it('shows a local run’s figures, linked to the Usage page the host names', async () => {
    const usage = localRun();
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/somewhere/usage',
        usage,
        error: null,
        isLocalBackend: true,
      })
    );
    expect(byTestId('run-usage-events')?.textContent).toBe(
      usage.events.toLocaleString('en-US')
    );
    expect(byTestId('run-usage-data-label')?.textContent).toBe(
      'Workflow Storage Writes (local)'
    );
    expect(byTestId('run-usage-data-written')?.textContent).toBe('2.02 KB');
    // Without a host Link, the figures are plain links to the given href.
    expect(links()).toEqual([
      {
        href: '/somewhere/usage',
        name: `${usage.events} events, open usage`,
      },
      {
        href: STORAGE_DOCS_URL,
        name: 'How Workflow Storage Writes (local) is counted (opens in a new tab)',
      },
      {
        href: '/somewhere/usage',
        name: '2.02 KB workflow storage writes (local), open usage',
      },
    ]);
  });

  it('says what a local run’s storage counts in the help tooltip', async () => {
    // Radix measures the tooltip; jsdom has no ResizeObserver.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const usage = localRun();
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage,
        error: null,
        isLocalBackend: true,
      })
    );
    await act(async () => {
      byTestId('run-usage-data-help')?.focus();
    });
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe(formatLocalDataWrittenNote(usage));
  });

  it('shows a dash for a Vercel run whose storage is unknown, and no local note', async () => {
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage: vercelRunUnknownStorage(),
        error: null,
        isLocalBackend: false,
      })
    );
    const figure = byTestId('run-usage-data-written');
    expect(figure?.textContent).toBe('—');
    expect(figure?.getAttribute('aria-label')).toBe(
      'Workflow Storage Writes unknown, open usage'
    );
    expect(byTestId('run-usage-data-label')?.textContent).toBe(
      'Workflow Storage Writes'
    );
    expect(byTestId('run-usage-data-help')).toBeNull();
    expect(byTestId('run-usage-events')?.textContent).toBe('13');
  });

  it('renders the figures as text on the Usage page itself', async () => {
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage: localRun(),
        error: null,
        isLocalBackend: true,
        onUsagePage: true,
      })
    );
    expect(links().map((l) => l.href)).toEqual([STORAGE_DOCS_URL]);
  });

  it('renders the host’s Link and Skeleton', async () => {
    const Link = ({ href, ...rest }: RunUsageLinkProps) =>
      createElement('a', { ...rest, href, 'data-host-link': href });
    const Skeleton = ({ className }: { className?: string }) =>
      createElement('div', { className, 'data-testid': 'host-skeleton' });
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage: undefined,
        error: null,
        isLocalBackend: true,
        components: { Link, Skeleton },
      })
    );
    // Pending: the host's placeholders, under the labels.
    expect(allByTestId('host-skeleton')).toHaveLength(2);
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage: localRun(),
        error: null,
        isLocalBackend: true,
        components: { Link, Skeleton },
      })
    );
    expect(
      Array.from(container.querySelectorAll('[data-host-link]')).map((a) =>
        a.getAttribute('data-testid')
      )
    ).toEqual(['run-usage-events', 'run-usage-data-written']);
    expect(allByTestId('host-skeleton')).toHaveLength(0);
  });

  it('uses the host’s check for its own retry message on a failed read', async () => {
    const error = new Error('Try again in a moment.');
    await render(
      createElement(RunUsageHeaderStats, {
        usageHref: '/u',
        usage: undefined,
        error,
        isLocalBackend: false,
        isReadFailed: (e) => e === error,
      })
    );
    expect(byTestId('run-usage-events')?.textContent).toBe('—');
    await render(
      createElement(RunUsagePage, {
        runHref: '/r',
        usage: undefined,
        error,
        isReadFailed: (e) => e === error,
      })
    );
    expect(byTestId('run-usage-error')?.textContent).toBe(
      'Try again in a moment.'
    );
    // Without the check, the message says what failed.
    await render(
      createElement(RunUsagePage, { runHref: '/r', usage: undefined, error })
    );
    expect(byTestId('run-usage-error')?.textContent).toBe(
      'Failed to read this run’s usage: Try again in a moment.'
    );
  });
});

describe('RunUsagePage', () => {
  it('shows a local run’s tables and the unbilled footer', async () => {
    const usage = localRun();
    await render(
      createElement(RunUsagePage, { runHref: '/r', usage, error: null })
    );
    expect(
      allByTestId('run-usage-type-label').map((el) => el.textContent)
    ).toEqual(['Steps', 'Hooks', 'Run']);
    expect(
      allByTestId('run-usage-child-label').map((el) => el.textContent)
    ).toEqual(['chargeCard', 'approval:order-1']);
    expect(byTestId('run-usage-retries')?.textContent).toBe('1 retry');
    expect(byTestId('run-usage-data-heading')?.textContent).toBe(
      'Storage Writes (local)'
    );
    expect(byTestId('run-usage-total')?.textContent).toBe('2.02 KB');
    expect(byTestId('run-usage-footer')?.textContent).toBe(
      "Local runs aren't billed. Counted from this run's log in your local data directory."
    );
    expect(links().map((l) => l.href)).toEqual([USAGE_DOCS_URL]);
  });

  it('shows a note in place of the storage table for a Vercel run with unknown storage, and links pricing', async () => {
    await render(
      createElement(RunUsagePage, {
        runHref: '/r',
        usage: vercelRunUnknownStorage(),
        error: null,
      })
    );
    expect(byTestId('run-usage-data')).toBeNull();
    expect(byTestId('run-usage-data-unavailable')?.textContent).toBe(
      "This run's storage isn't recorded, so its size is unknown."
    );
    expect(byTestId('run-usage-footer')?.textContent).toBe(
      'Not your final bill.'
    );
    expect(links().map((l) => l.href)).toEqual([
      USAGE_DOCS_URL,
      WORKFLOW_PRICING_DOCS_URL,
    ]);
  });

  it('says a run with no events has none yet', async () => {
    await render(
      createElement(RunUsagePage, {
        runHref: '/r',
        usage: emptyRun(),
        error: null,
      })
    );
    expect(byTestId('run-usage-types')).toBeNull();
    expect(byTestId('run-usage-page')?.textContent).toContain(
      'This run has no events yet.'
    );
  });

  it('links back to the host’s run page where the World has no usage', async () => {
    await render(
      createElement(RunUsagePage, {
        runHref: '/somewhere/run',
        usage: null,
        error: null,
      })
    );
    expect(byTestId('run-usage-unsupported')).not.toBeNull();
    expect(links()).toEqual([{ href: '/somewhere/run', name: 'Back to run' }]);
  });

  it('shows the skeleton until the first read answers', async () => {
    await render(
      createElement(RunUsagePage, {
        runHref: '/r',
        usage: undefined,
        error: null,
      })
    );
    expect(byTestId('run-usage-skeleton')).not.toBeNull();
    const host = ({ className }: { className?: string }) =>
      createElement('div', { className, 'data-testid': 'host-skeleton' });
    await render(
      createElement(RunUsagePageSkeleton, { components: { Skeleton: host } })
    );
    expect(allByTestId('host-skeleton').length).toBeGreaterThan(0);
  });
});

describe('usageVisible', () => {
  it('shows usage a World returned, and the pending read only on the Local World', () => {
    expect(usageVisible(localRun(), false)).toBe(true);
    expect(usageVisible(vercelRunUnknownStorage(), false)).toBe(true);
    expect(usageVisible(undefined, true)).toBe(true);
    expect(usageVisible(undefined, false)).toBe(false);
    // `null`: the World does not count usage, so nothing shows.
    expect(usageVisible(null, true)).toBe(false);
  });
});
