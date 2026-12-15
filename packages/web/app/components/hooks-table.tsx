import {
  Button,
  HookResolveModalWrapper,
  ResolveHookDropdownItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useHookActions,
} from '@workflow/web-shared';
import type { Hook } from '@workflow/world';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  RefreshCw,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert';
import { Card, CardContent } from '~/components/ui/card';
import { DocsLink } from '~/components/ui/docs-link';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '~/components/ui/table';
import { fetchEvents } from '~/lib/rpc-client';
import type { AnalyticsPageInfo, EnvMap, HookListItem } from '~/lib/types';
import {
  fetchHookToken,
  getErrorMessage,
  getErrorTitle,
  resumeHook,
  useWorkflowHooks,
} from '~/lib/workflow-api-client';
import { CopyableText } from './display-utils/copyable-text';
import { HookTokenCell } from './display-utils/hook-token-cell';
import { RelativeTime } from './display-utils/relative-time';
import { TableSkeleton } from './display-utils/table-skeleton';

interface HooksTableProps {
  runId?: string;
  onHookClick: (hookId: string, runId?: string) => void;
  selectedHookId?: string;
}

/**
 * The time window a project-wide hook listing covers, when the backend bounds
 * it by the plan's lookback window (its `pageInfo`), or null when it doesn't.
 */
export function hookListWindowLabel(
  pageInfo: AnalyticsPageInfo | undefined
): string | null {
  if (!pageInfo) return null;
  const days = pageInfo.currentLookbackDays;
  return `Last ${days} day${days === 1 ? '' : 's'}`;
}

/** The empty-state line, naming the window when the listing has one. */
export function hookListEmptyMessage(windowLabel: string | null): string {
  return windowLabel
    ? `No hooks found in the ${windowLabel.toLowerCase()}.`
    : 'No hooks found.';
}

interface InvocationData {
  count: number | Error;
  hasMore: boolean;
  loading: boolean;
}

/**
 * HooksTable - Displays hooks with server-side pagination.
 * Uses the PaginatingTable pattern similar to RunsTable.
 * Fetches invocation counts in the background for each hook.
 *
 * World configuration is read from server-side environment variables.
 * The env object passed to server actions is empty - the server uses process.env.
 */
export function HooksTable({
  runId,
  onHookClick,
  selectedHookId,
}: HooksTableProps) {
  const [lastRefreshTime, setLastRefreshTime] = useState<Date | null>(
    () => new Date()
  );
  // Empty env object - server actions read from process.env
  const env: EnvMap = useMemo(() => ({}), []);

  const {
    data,
    error,
    nextPage,
    previousPage,
    hasNextPage,
    hasPreviousPage,
    refresh,
    pageInfo,
    analyticsPageInfo,
  } = useWorkflowHooks(env, {
    runId,
    sortOrder: 'desc',
  });

  // Hook actions for resolve functionality
  const hookActions = useHookActions({
    onResolve: async (hook, payload) => {
      // List rows are metadata-only; fetch the secret token on demand just
      // before resuming, keyed by the hook's run/hook id.
      const token = await fetchHookToken(env, hook.runId, hook.hookId);
      await resumeHook(env, token, payload);
    },
    callbacks: {
      onSuccess: refresh,
    },
  });

  const loading = data.isLoading;
  const hooks = data.data ?? [];
  // Without a run, the backend may bound the listing by the plan's lookback
  // window; say so, as the runs list does.
  const windowLabel = hookListWindowLabel(
    runId === undefined ? analyticsPageInfo : undefined
  );

  // Refresh current page without resetting state (prevents layout shift)
  const onRefresh = () => {
    setLastRefreshTime(() => new Date());
    refresh();
  };

  // Track invocation counts per hook (fetched in background)
  const [invocationData, setInvocationData] = useState<
    Map<string, InvocationData>
  >(new Map());

  // Fetch invocation counts for hooks by loading all events for the run
  useEffect(() => {
    if (!hooks.length || !runId) return;

    const fetchInvocations = async () => {
      // Initialize all hooks as loading
      const initialData = new Map<string, InvocationData>();
      for (const hook of hooks) {
        initialData.set(hook.hookId, {
          count: 0,
          hasMore: false,
          loading: true,
        });
      }
      setInvocationData(initialData);

      try {
        const serverResult = await fetchEvents(env, runId, {
          sortOrder: 'asc',
          limit: 1000,
        });

        if (!serverResult.success) {
          // Mark all as not loading with 0 counts
          setInvocationData((prev) => {
            const updated = new Map(prev);
            for (const hook of hooks) {
              updated.set(hook.hookId, {
                count: 0,
                hasMore: false,
                loading: false,
              });
            }
            return updated;
          });
          return;
        }

        const allEvents = serverResult.data.data;
        const hookIds = new Set(hooks.map((h) => h.hookId));

        // Count hook_received events per hook
        const counts = new Map<string, number>();
        for (const event of allEvents) {
          if (
            event.eventType === 'hook_received' &&
            event.correlationId &&
            hookIds.has(event.correlationId)
          ) {
            counts.set(
              event.correlationId,
              (counts.get(event.correlationId) ?? 0) + 1
            );
          }
        }

        setInvocationData((prev) => {
          const updated = new Map(prev);
          for (const hook of hooks) {
            updated.set(hook.hookId, {
              count: counts.get(hook.hookId) ?? 0,
              hasMore: serverResult.data.hasMore,
              loading: false,
            });
          }
          return updated;
        });
      } catch {
        setInvocationData((prev) => {
          const updated = new Map(prev);
          for (const hook of hooks) {
            updated.set(hook.hookId, {
              count: 0,
              hasMore: false,
              loading: false,
            });
          }
          return updated;
        });
      }
    };

    fetchInvocations();
  }, [hooks, env, runId]);

  // Render invocation count for a hook
  const renderInvocationCount = (hook: HookListItem) => {
    // Counts come from one run's events, so a list across runs has none.
    if (!runId) {
      return <span className="text-muted-foreground">-</span>;
    }
    const data = invocationData.get(hook.hookId);

    if (!data || data.loading) {
      return <span className="text-muted-foreground text-xs">...</span>;
    }

    if (data.count instanceof Error) {
      return <span className="text-muted-foreground">Error</span>;
    }

    if (data.count === 0) {
      return <span className="text-muted-foreground">0</span>;
    }

    const displayText = data.hasMore ? `${data.count}+` : `${data.count}`;

    if (data.hasMore) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="font-semibold cursor-help">{displayText}</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">
            <div className="text-xs">
              Showing first 100 invocations. There may be more.
            </div>
          </TooltipContent>
        </Tooltip>
      );
    }

    return <span className="font-semibold">{displayText}</span>;
  };

  return (
    <div>
      {/* Modal for resolving hooks - rendered at top level */}
      <HookResolveModalWrapper hookActions={hookActions} />

      <div className="flex items-center justify-between">
        <div className="flex items-end gap-2">
          <p className="text-sm text-muted-foreground">Last refreshed</p>
          {lastRefreshTime && (
            <RelativeTime
              date={lastRefreshTime}
              className="text-sm text-muted-foreground"
              type="distance"
            />
          )}
        </div>
        <div className="flex items-center gap-4">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="secondary"
                size="small"
                onClick={onRefresh}
                loading={loading}
                prefix={<RefreshCw />}
              >
                Refresh
              </Button>
            </TooltipTrigger>
            <TooltipContent>Note that this resets pages</TooltipContent>
          </Tooltip>
        </div>
      </div>
      {error ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{getErrorTitle(error, 'Error loading hooks')}</AlertTitle>
          <AlertDescription>{getErrorMessage(error)}</AlertDescription>
        </Alert>
      ) : !loading && (!hooks || hooks.length === 0) ? (
        <div className="text-center py-8 text-muted-foreground">
          {hookListEmptyMessage(windowLabel)}
          <br />
          <DocsLink href="https://workflow-sdk.dev/docs/api-reference/workflow/create-hook">
            Learn how to create a hook
          </DocsLink>
        </div>
      ) : loading && !data?.data ? (
        <TableSkeleton variant="hooks" />
      ) : (
        <>
          <Card className="overflow-hidden mt-4 bg-background">
            <CardContent className="p-0 max-h-[calc(100vh-280px)] overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10">
                      Hook ID
                    </TableHead>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10">
                      Run ID
                    </TableHead>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10">
                      Token
                    </TableHead>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10">
                      Created
                    </TableHead>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10">
                      Invocations
                    </TableHead>
                    <TableHead className="sticky top-0 bg-background z-10 border-b shadow-sm h-10 w-10"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {hooks.map((hook) => (
                    <TableRow
                      key={hook.hookId}
                      className="cursor-pointer group relative"
                      onClick={() => onHookClick(hook.hookId, hook.runId)}
                      data-selected={hook.hookId === selectedHookId}
                    >
                      <TableCell className="font-mono text-xs py-2">
                        <CopyableText text={hook.hookId} overlay>
                          {hook.hookId}
                        </CopyableText>
                      </TableCell>
                      <TableCell className="font-mono text-xs py-2">
                        <CopyableText text={hook.runId} overlay>
                          {hook.runId}
                        </CopyableText>
                      </TableCell>
                      <TableCell className="font-mono text-xs py-2">
                        <HookTokenCell
                          env={env}
                          runId={hook.runId}
                          hookId={hook.hookId}
                        />
                      </TableCell>
                      <TableCell className="py-2 text-muted-foreground text-xs">
                        {hook.createdAt ? (
                          <RelativeTime date={hook.createdAt} />
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className="py-2">
                        {renderInvocationCount(hook)}
                      </TableCell>
                      <TableCell className="py-2">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="tertiary"
                              size="small"
                              shape="square"
                              aria-label="Hook actions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <ResolveHookDropdownItem
                              // List rows omit the secret token; the resolve
                              // flow fetches it on demand. The shared component
                              // only forwards the hook back to onResolve, which
                              // reads its run/hook id, so this cast is safe.
                              hook={hook as Hook}
                              stopPropagation
                              onResolveClick={hookActions.openResolveModal}
                              DropdownMenuItem={DropdownMenuItem}
                            />
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <div className="flex items-center justify-between mt-4">
            <div className="text-sm text-muted-foreground">
              {[pageInfo, windowLabel].filter(Boolean).join(' · ')}
            </div>
            <div className="flex gap-2 items-center">
              <Button
                variant="secondary"
                size="small"
                onClick={previousPage}
                disabled={!hasPreviousPage}
                prefix={<ChevronLeft />}
              >
                Previous
              </Button>
              <Button
                variant="secondary"
                size="small"
                onClick={nextPage}
                disabled={!hasNextPage}
                suffix={<ChevronRight />}
              >
                Next
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
