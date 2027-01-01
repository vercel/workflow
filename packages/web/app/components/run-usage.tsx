import {
  type RunUsageComponents,
  type RunUsageLinkProps,
  RunUsageHeaderStats as SharedRunUsageHeaderStats,
  RunUsagePage as SharedRunUsagePage,
  RunUsagePageSkeleton as SharedRunUsagePageSkeleton,
} from '@workflow/web-shared';
import type { ComponentProps } from 'react';
import { Link } from 'react-router';
import { isUsageReadFailed } from '~/lib/client/workflow-errors';
import { Skeleton } from './ui/skeleton';

export {
  dataWrittenLabel,
  formatRunEventTypes,
  STORAGE_DOCS_URL,
  USAGE_TABLES_LAYOUT,
  usageVisible,
} from '@workflow/web-shared';

/** The run's Usage page. */
export function runUsagePath(runId: string): string {
  return `/run/${encodeURIComponent(runId)}/usage`;
}

/** The run's page (Trace, Events, Streams). */
export function runPath(runId: string): string {
  return `/run/${encodeURIComponent(runId)}`;
}

/** The shared components' links, followed in-app by the router. */
function RouterLink({ href, ...rest }: RunUsageLinkProps) {
  return <Link to={href} {...rest} />;
}

/** This app's router link and skeleton, in the shared usage components. */
const COMPONENTS: RunUsageComponents = { Link: RouterLink, Skeleton };

type SharedHeaderProps = ComponentProps<typeof SharedRunUsageHeaderStats>;
type SharedPageProps = ComponentProps<typeof SharedRunUsagePage>;

/**
 * The run header's Events and Storage figures (from `@workflow/web-shared`),
 * linking to this app's Usage route.
 */
export function RunUsageHeaderStats({
  runId,
  ...props
}: Omit<SharedHeaderProps, 'usageHref' | 'isReadFailed' | 'components'> & {
  runId: string;
}) {
  return (
    <SharedRunUsageHeaderStats
      {...props}
      usageHref={runUsagePath(runId)}
      isReadFailed={isUsageReadFailed}
      components={COMPONENTS}
    />
  );
}

/** The run's Usage page (from `@workflow/web-shared`), in this app. */
export function RunUsagePage({
  runId,
  ...props
}: Omit<SharedPageProps, 'runHref' | 'isReadFailed' | 'components'> & {
  runId: string;
}) {
  return (
    <SharedRunUsagePage
      {...props}
      runHref={runPath(runId)}
      isReadFailed={isUsageReadFailed}
      components={COMPONENTS}
    />
  );
}

/** The Usage page's skeleton, with this app's skeleton. */
export function RunUsagePageSkeleton() {
  return <SharedRunUsagePageSkeleton components={COMPONENTS} />;
}
