import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCancellationJob } from '~/lib/rpc-client';
import { ServerConfigProvider } from '~/lib/world-config-context';
import { CancellationJobControl } from './cancellation-job';

vi.mock('~/lib/rpc-client', () => ({ startCancellationJob: vi.fn() }));

const target = 'preview (team_example/prj_example)';
const workflowName = 'workflow//./orders//submit';
const jobId = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCE';
const running = {
  jobId,
  sequence: 1,
  status: 'running',
  total: 40_000,
  processed: 21_000,
  cancelled: 21_000,
  alreadyCancelled: 0,
  notFound: 0,
  notCancellable: 0,
  failed: 0,
  truncated: false,
};
const onFinished = vi.fn();

class ProgressEvents {
  static instances: ProgressEvents[] = [];
  close = vi.fn();
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  constructor(readonly url: string) {
    ProgressEvents.instances.push(this);
  }
  publish(value: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(value) }));
  }
}

function show({
  selected = false,
  readOnly = false,
  query = '',
  local = false,
} = {}) {
  return render(
    <MemoryRouter
      initialEntries={[`/?workflow=unrelated&status=running${query}`]}
    >
      <ServerConfigProvider
        serverConfig={{
          backendId: local ? 'local' : 'vercel',
          backendDisplayName: local ? 'Local' : 'Vercel',
          publicEnv: {},
          sensitiveEnvKeys: [],
          readOnly,
          displayInfo: local
            ? undefined
            : { 'vercel.cancellationTarget': target },
        }}
      >
        <CancellationJobControl
          hasSelection={selected}
          onFinished={onFinished}
        />
      </ServerConfigProvider>
    </MemoryRouter>
  );
}

const trigger = () => screen.getByRole('button', { name: 'Cancel by name' });
const confirm = () =>
  screen.getByRole('button', { name: 'Cancel active runs' });
const field = () =>
  screen.getByRole('textbox', { name: 'Exact workflow name' });
const enter = (value: string) =>
  fireEvent.change(field(), { target: { value } });

beforeEach(() => {
  vi.stubGlobal('EventSource', ProgressEvents);
  window.__WORKFLOW_BASENAME__ = '/_workflow';
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  ProgressEvents.instances.length = 0;
  delete window.__WORKFLOW_BASENAME__;
  vi.unstubAllGlobals();
});

describe('Cancel by name', () => {
  it('does not widen a checked selection or expose the action on local backends', () => {
    const view = show({ selected: true });
    expect(trigger().hasAttribute('disabled')).toBe(true);
    view.unmount();
    show({ local: true, query: `&cancellationJob=${jobId}` });
    expect(screen.queryByText('Cancel by name')).toBeNull();
    expect(ProgressEvents.instances).toHaveLength(0);
  });

  it('requires a valid name and explicit confirmation independent of the table filters', () => {
    show();
    fireEvent.click(trigger());
    expect(screen.getByRole('alertdialog').textContent).toContain(target);
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'last 30 days'
    );
    expect((field() as HTMLTextAreaElement).value).toBe('');
    for (const invalid of ['', '  ', 'x'.repeat(256), 'a\nb']) {
      enter(invalid);
      expect(confirm().hasAttribute('disabled')).toBe(true);
    }
    enter(workflowName);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(startCancellationJob).not.toHaveBeenCalled();
  });

  it('reuses the submission key after a lost response and follows the job by ID', async () => {
    vi.mocked(startCancellationJob)
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce({ success: true, data: jobId });
    show();
    fireEvent.click(trigger());
    enter(workflowName);
    fireEvent.click(confirm());
    await waitFor(() => expect(confirm().hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm());
    await screen.findByText(jobId);
    const [[first], [second]] = vi.mocked(startCancellationJob).mock.calls;
    expect(first).toEqual({
      target,
      workflowName,
      idempotencyKey: expect.any(String),
    });
    expect(second).toEqual(first);
    expect(ProgressEvents.instances[0].url).toBe(
      `/_workflow/api/cancellation-jobs/${jobId}/stream`
    );
  });

  it('reattaches read-only, keeps the last counts across disconnections, and closes on terminal progress', () => {
    show({ readOnly: true, query: `&cancellationJob=${jobId}` });
    expect(screen.queryByText('Cancel by name')).toBeNull();
    const [events] = ProgressEvents.instances;
    events.publish(running);
    act(() => events.onerror?.());
    expect(screen.getByText('21,000 of 40,000 processed')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(events.close).toHaveBeenCalled();
    const next = ProgressEvents.instances[1];
    next.publish({ ...running, sequence: 0, processed: 0 });
    expect(screen.getByText('21,000 of 40,000 processed')).toBeDefined();
    next.publish({
      ...running,
      status: 'failed',
      sequence: 2,
      error: 'Job failed',
      truncated: true,
    });
    expect(screen.getByText('Job failed')).toBeDefined();
    expect(screen.getByText(/reached its limit/)).toBeDefined();
    expect(next.close).toHaveBeenCalled();
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(startCancellationJob).not.toHaveBeenCalled();
  });

  it('stops watching on dismiss without stopping the job', async () => {
    show({ query: `&cancellationJob=${jobId}` });
    const [events] = ProgressEvents.instances;
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(events.close).toHaveBeenCalled());
    expect(onFinished).not.toHaveBeenCalled();
    expect(startCancellationJob).not.toHaveBeenCalled();
  });
});
