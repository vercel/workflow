import { Button, CopyButton, Spinner } from '@workflow/web-shared';
import {
  CANCELLATION_JOB_MAX_LIMIT,
  CancellationJobIdSchema,
  type CancellationJobSnapshot,
  CancellationJobSnapshotSchema,
  isTerminalCancellationJob,
} from '@workflow/world';
import { XCircle } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { apiBase } from '~/lib/api-base';
import { getErrorMessage, unwrapOrThrow } from '~/lib/client/workflow-errors';
import { startCancellationJob } from '~/lib/rpc-client';
import { useOptimisticSearchParams } from '~/lib/url-state';
import { useServerConfig } from '~/lib/world-config-context';
import { StatusBadge } from './display-utils/status-badge';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './ui/alert-dialog';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from './ui/sheet';
import { Skeleton } from './ui/skeleton';

/** Separate from the selection bar. Neither a filter nor checked rows are a job target. */
export function CancellationJobControl({
  hasSelection,
  onFinished,
}: {
  hasSelection: boolean;
  onFinished: () => void;
}) {
  const { serverConfig } = useServerConfig();
  const [params, update] = useOptimisticSearchParams();
  const target = serverConfig.displayInfo?.['vercel.cancellationTarget'];
  if (!target) return null;
  const id = CancellationJobIdSchema.safeParse(params.get('cancellationJob'));
  return (
    <>
      {!serverConfig.readOnly && (
        <CancelByName
          key={target}
          target={target}
          disabled={hasSelection}
          onStarted={(jobId) => update({ cancellationJob: jobId })}
        />
      )}
      {id.success && (
        <ProgressSheet
          key={id.data}
          jobId={id.data}
          target={target}
          onFinished={onFinished}
          onClose={() => update({ cancellationJob: null }, { replace: true })}
        />
      )}
    </>
  );
}

function CancelByName({
  target,
  disabled,
  onStarted,
}: {
  target: string;
  disabled: boolean;
  onStarted: (jobId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [workflowName, setWorkflowName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const key = useRef<string | null>(null);
  const field = useId();
  // Never truncate a pasted ID or derive a destructive target from a short name.
  const valid =
    workflowName.trim().length > 0 &&
    workflowName.length <= 255 &&
    !/[\r\n]/.test(workflowName);

  async function submit() {
    if (submitting || disabled || !valid) return;
    setSubmitting(true);
    toast.dismiss(field);
    try {
      // A lost response may hide a successful submission. Retrying the same
      // name from this dialog must return the same job.
      key.current ??= crypto.randomUUID();
      const jobId = await unwrapOrThrow(
        startCancellationJob({
          target,
          workflowName,
          idempotencyKey: key.current,
        })
      );
      key.current = null;
      setOpen(false);
      onStarted(jobId);
    } catch (error) {
      toast.error('Could not confirm cancellation job', {
        id: field,
        description:
          error instanceof Error ? getErrorMessage(error) : 'Try again.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (submitting) return;
        if (next) setWorkflowName('');
        else toast.dismiss(field);
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          size="small"
          variant="secondary"
          prefix={<XCircle />}
          disabled={disabled}
          title={
            disabled ? 'Clear your row selection to cancel by name' : undefined
          }
        >
          Cancel by name
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel active runs by name?</AlertDialogTitle>
          <AlertDialogDescription className="text-copy-14 text-gray-900 wrap-anywhere">
            In <strong>{target}</strong>, cancel up to{' '}
            {CANCELLATION_JOB_MAX_LIMIT.toLocaleString('en-US')} pending and
            running runs created in the last 30 days. This includes runs outside
            the current table filters. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid min-w-0 gap-2">
          <label className="text-label-14" htmlFor={field}>
            Exact workflow name
          </label>
          <textarea
            id={field}
            rows={5}
            spellCheck={false}
            disabled={submitting}
            className="h-44 resize-none rounded-md border bg-background-100 px-3 py-2 text-copy-13-mono focus-visible:outline-ring sm:h-28"
            placeholder="workflow//./orders//submit"
            aria-describedby={`${field}-hint`}
            aria-invalid={!!workflowName && !valid}
            value={workflowName}
            onChange={(event) => {
              key.current = null;
              setWorkflowName(event.target.value);
            }}
          />
          <p id={`${field}-hint`} className="text-copy-13 text-gray-900">
            {workflowName && !valid
              ? 'Enter one nonblank name of up to 255 characters.'
              : 'Copy the full name from the Workflow column.'}
          </p>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={submitting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={!valid || submitting || disabled}
            className="gap-2 bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {submitting ? <Spinner size="sm" /> : <XCircle aria-hidden />}
            Cancel active runs
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ProgressSheet({
  jobId,
  target,
  onFinished,
  onClose,
}: {
  jobId: string;
  target: string;
  onFinished: () => void;
  onClose: () => void;
}) {
  const [snapshot, setSnapshot] = useState<CancellationJobSnapshot>();
  const [connectionError, setConnectionError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const finished = useEffectEvent(onFinished);

  useEffect(() => {
    if (attempt > 0) setConnectionError(false);
    const events = new EventSource(
      `${apiBase()}/api/cancellation-jobs/${jobId}/stream`
    );
    events.onerror = () => setConnectionError(true);
    events.onmessage = ({ data }) => {
      try {
        const next = CancellationJobSnapshotSchema.parse(JSON.parse(data));
        if (next.jobId !== jobId)
          throw new Error('Unexpected cancellation job');
        setConnectionError(false);
        setSnapshot((prev) =>
          !prev || next.sequence > prev.sequence ? next : prev
        );
        if (isTerminalCancellationJob(next)) {
          events.close();
          finished();
        }
      } catch {
        events.close();
        setConnectionError(true);
      }
    };
    return () => events.close();
  }, [jobId, attempt]);

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" className="w-full sm:max-w-md gap-0">
        <SheetHeader>
          <SheetTitle>Cancellation job</SheetTitle>
          <SheetDescription className="wrap-anywhere">
            {target}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          <div>
            <p className="text-label-13 text-gray-900">Job ID</p>
            <div className="flex items-center gap-1">
              <code className="text-label-13-mono break-all">{jobId}</code>
              <CopyButton
                aria-label="Copy job ID"
                textToCopy={jobId}
                size="small"
              />
            </div>
          </div>
          {(snapshot || !connectionError) && <Progress snapshot={snapshot} />}
          {connectionError && (
            <p role="alert" className="text-copy-14 text-red-800">
              Live progress is unavailable. The job may still be running.
            </p>
          )}
          <p className="text-copy-13 text-gray-900">
            Save this page URL to check progress later. Closing this panel
            doesn’t stop the job.
          </p>
        </div>
        <SheetFooter>
          {connectionError && (
            <Button onClick={() => setAttempt((n) => n + 1)}>Reconnect</Button>
          )}
          <SheetClose asChild>
            <Button variant="secondary">Done</Button>
          </SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

const outcomes = {
  cancelled: 'Cancelled',
  alreadyCancelled: 'Already cancelled',
  notCancellable: 'Not cancellable',
  notFound: 'Not found',
  failed: 'Failed',
} as const;

function Progress({ snapshot }: { snapshot?: CancellationJobSnapshot }) {
  return (
    <div className="space-y-4">
      <div
        aria-live="polite"
        className="flex h-5 items-center justify-between gap-2 text-label-14 tabular-nums"
      >
        {snapshot ? (
          <>
            <StatusBadge status={snapshot.status} />
            <span>
              {snapshot.processed.toLocaleString('en-US')}
              {snapshot.total !== null &&
                ` of ${snapshot.total.toLocaleString('en-US')}`}{' '}
              processed
            </span>
          </>
        ) : (
          <>
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 w-36" />
          </>
        )}
      </div>
      <dl className="divide-y rounded-lg border px-3">
        {Object.entries(outcomes).map(([key, label]) => (
          <div
            key={key}
            className="flex h-10 items-center justify-between text-label-14"
          >
            <dt className="text-gray-900">{label}</dt>
            <dd
              className={
                key === 'failed' && snapshot?.failed
                  ? 'text-red-800 tabular-nums'
                  : 'tabular-nums'
              }
            >
              {snapshot ? (
                snapshot[key as keyof typeof outcomes].toLocaleString('en-US')
              ) : (
                <Skeleton className="h-4 w-12" />
              )}
            </dd>
          </div>
        ))}
      </dl>
      {snapshot?.status === 'completed' && snapshot.total === 0 && (
        <p className="text-copy-14 text-gray-900">No matching active runs.</p>
      )}
      {snapshot?.truncated && (
        <p className="text-copy-14 text-amber-800">
          The job reached its limit. Some matching runs weren’t included.
        </p>
      )}
      {snapshot?.error && (
        <p role="alert" className="text-copy-14 text-red-800 wrap-anywhere">
          {snapshot.error}
        </p>
      )}
    </div>
  );
}
