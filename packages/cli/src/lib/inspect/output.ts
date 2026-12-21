import {
  deriveRunPayloadKeys,
  type EncryptionKeyParam,
  getDeserializeStream,
  getExternalRevivers,
} from '@workflow/core/serialization';
import { isVercelWorldTarget } from '@workflow/utils';
import { parseStepName, parseWorkflowName } from '@workflow/utils/parse-name';
import {
  type Event,
  type Hook,
  isWaitEventType,
  type Step,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { markRunsListDeprecationWarned } from '@workflow/world-vercel';
import chalk from 'chalk';
import Table from 'easy-table';
import { logger } from '../config/log.js';
import type { InspectCLIOptions } from '../config/types.js';
import {
  errorMessage,
  isObservabilityUpgradeRequiredError,
  reportActionableApiError,
} from './errors.js';
import {
  type EncryptionKeyResolver,
  hydrateResourceIO,
  isEncryptedRef,
  isExpiredRef,
} from './hydration.js';
import { stringifyJSON } from './json.js';
import { formatRelativeTime } from './relative-time.js';
import {
  planWindowStartFromResponse,
  resolveTimeWindow,
} from './time-window.js';
import { formatRunUsageText, usageTextColor } from './usage.js';
import { resolveWorkflowNameFilter } from './workflow-name.js';

/**
 * Create an EncryptionKeyResolver from a World instance.
 * Returns null if decrypt is false; encrypted data will show as a placeholder.
 *
 * The resolver reads the run's metadata (cached per runId) for the
 * deploymentId the World needs to find the key. It reads metadata only: the
 * default `resolveData` would also resolve the run's whole input and output.
 */
function createResolver(world: World, decrypt: boolean): EncryptionKeyResolver {
  if (!decrypt) return null;
  if (!world.getEncryptionKeyForRun) return null;
  const cache = new Map<string, Promise<Uint8Array | undefined>>();
  return (runId: string) => {
    let cached = cache.get(runId);
    if (!cached) {
      cached = world.runs
        .get(runId, { resolveData: 'none' })
        .then(({ deploymentId }) =>
          world.getEncryptionKeyForRun!(runId, { deploymentId })
        );
      cache.set(runId, cached);
    }
    return cached;
  };
}

import {
  type AnalyticsPageInfo,
  fetchAllPages,
  moreResultsMessage,
  type PageData,
  setupListPagination,
} from './pagination.js';
import { streamToConsole } from './stream.js';
import {
  formatISODate,
  formatStatus as formatStatusAbbrev,
  getDisplaySettings,
  getTerminalWidth,
  isCI,
} from './terminal-utils.js';

const DEFAULT_PAGE_SIZE = 20;
let TABLE_TRUNCATE_IO_LENGTH = 15; // Will be adjusted based on terminal width

const WORKFLOW_RUN_IO_PROPS: (keyof WorkflowRun)[] = ['input', 'output'];

const STEP_IO_PROPS: (keyof Step)[] = ['input', 'output'];

const WORKFLOW_RUN_LISTED_PROPS: (keyof WorkflowRun)[] = [
  'runId',
  'workflowName',
  'status',
  'startedAt',
  'completedAt',
  ...WORKFLOW_RUN_IO_PROPS,
];

const STEP_LISTED_PROPS: (keyof Step)[] = [
  'runId',
  'stepId',
  'stepName',
  'status',
  'startedAt',
  'completedAt',
  ...STEP_IO_PROPS,
];

const EVENT_IO_PROPS: (keyof Event | 'eventData')[] = ['eventData'];

const EVENT_LISTED_PROPS: (keyof Event | 'eventData')[] = [
  'eventId',
  'eventType',
  'correlationId',
  'createdAt',
  ...EVENT_IO_PROPS,
];

// const HOOK_DATA_PROPS: (keyof Hook | 'hasResponse')[] = ['hasResponse'];

const HOOK_LISTED_PROPS: (keyof Hook | 'hasResponse')[] = [
  'runId',
  'hookId',
  'ownerId',
  'createdAt',
  // ...HOOK_DATA_PROPS,
];

interface Sleep {
  correlationId: string;
  runId: string;
  eventId: string;
  createdAt: Date;
  resumeAt: Date | undefined;
  completedAt: Date | undefined;
}

const WAIT_LISTED_PROPS: (keyof Sleep)[] = [
  'correlationId',
  'eventId',
  'createdAt',
  'resumeAt',
  'completedAt',
];

const STATUS_COLORS: Record<string, (value: string) => string> = {
  running: chalk.blue,
  completed: chalk.green,
  failed: chalk.red,
  cancelled: chalk.strikethrough.yellow,
  pending: chalk.blue,
  waiting: chalk.blue,
};

const isStreamId = (value: string) => {
  return typeof value === 'string' && value.startsWith('strm_');
};

const showStatusLegend = () => {
  logger.log('\nStatus Legend:');
  const statuses = [
    'running',
    'completed',
    'failed',
    'cancelled',
    'pending',
    'waiting',
  ];

  const legendItems = statuses.map((status) => {
    const colorFunc = STATUS_COLORS[status];
    const abbrev = formatStatusAbbrev(status, true);
    return `${colorFunc(abbrev)} = ${status}`;
  });

  logger.log(`  ${legendItems.join('  ')}`);
  logger.log('');
};

const isSleepStep = (stepName: string) => {
  return stepName.includes('-sleep');
};

const extractErrorMessage = (
  err: Record<string, unknown>
): string | undefined => {
  if (err.message && typeof err.message === 'string') {
    return err.message;
  }

  if (err.body && typeof err.body === 'object') {
    const body = err.body as Record<string, unknown>;
    if (body.message && typeof body.message === 'string') {
      return body.message;
    }
    if (body.error && typeof body.error === 'string') {
      return body.error;
    }
  }

  return undefined;
};

const getPageInfo = (result: unknown): AnalyticsPageInfo | undefined => {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('pageInfo' in result)
  ) {
    return undefined;
  }
  return (result as { pageInfo?: AnalyticsPageInfo }).pageInfo;
};

const handleApiError = (error: unknown, backend?: string): boolean => {
  // Access, plan, and locally-rejected-argument errors, in one place shared
  // with the callers that handle that set without the HTTP arms below.
  if (reportActionableApiError(error, backend)) {
    return true;
  }

  // Handle other HTTP errors
  if (error && typeof error === 'object') {
    const err = error as Record<string, unknown>;

    // Handle 400 Bad Request
    if (err.status === 400) {
      logger.error('Bad Request: The request was invalid.');
      const message = extractErrorMessage(err);
      if (message) {
        logger.error(`Details: ${message}`);
      }
      return true;
    }

    // Handle other HTTP errors (404, 500, etc.)
    if (typeof err.status === 'number' && err.status >= 400) {
      logger.error(`HTTP Error ${err.status}: ${getStatusText(err.status)}`);
      const message = extractErrorMessage(err);
      if (message) {
        logger.error(`Details: ${message}`);
      }
      return true;
    }
  }

  return false;
};

const getStatusText = (status: number): string => {
  const statusTexts: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    402: 'Payment Required',
    403: 'Forbidden',
    404: 'Not Found',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
  };
  return statusTexts[status] || 'Unknown Error';
};

const truncateNameIfNeeded = (name: string, maxLength: number): string => {
  return maxLength < name.length ? `${name.substring(0, maxLength)}...` : name;
};

const formatNameField = (
  nameNonUnique: string,
  truncateLength: number,
  isSleep: boolean
): string => {
  const truncatedName = truncateNameIfNeeded(nameNonUnique, truncateLength);
  if (isSleep) {
    return chalk.yellowBright(truncatedName);
  }
  return chalk.blue.blueBright(truncatedName);
};

const formatIdField = (
  prop: string,
  value: unknown,
  shouldTruncateIds: boolean
): string | undefined => {
  const valueStr = String(value);
  const idStr = shouldTruncateIds ? truncateIdToLastChars(valueStr) : valueStr;
  if (prop === 'streamId') {
    return chalk.green(idStr);
  }
  return idStr;
};

export const formatTableValue = (
  prop: string,
  value: unknown,
  opts: InspectCLIOptions = {},
  displaySettings?: ReturnType<typeof getDisplaySettings>,
  item?: Record<string, unknown>
) => {
  const namesTruncate = displaySettings?.namesTruncateLength ?? 40;
  const shouldTruncateIds = displaySettings?.truncateIdsToLastChars ?? false;

  // Handle IDs with potential truncation
  if (
    [
      'streamId',
      'runId',
      'stepId',
      'hookId',
      'eventId',
      'correlationId',
      'ownerId',
    ].includes(prop)
  ) {
    return formatIdField(prop, value, shouldTruncateIds);
  }

  // Handle names with truncation
  if (prop === 'stepName') {
    const nameNonUnique = parseStepName(String(value))?.shortName || '?';
    return formatNameField(
      nameNonUnique,
      namesTruncate,
      isSleepStep(String(value))
    );
  }

  if (prop === 'workflowName') {
    const nameNonUnique = parseWorkflowName(String(value))?.shortName || '?';
    const truncatedName = truncateNameIfNeeded(nameNonUnique, namesTruncate);
    return chalk.blue.blueBright(truncatedName);
  }

  if (prop === 'output' || prop === 'input' || prop === 'error') {
    if (
      item &&
      'expiredAt' in item &&
      item.expiredAt != null &&
      new Date(item.expiredAt as string | number | Date) < new Date()
    ) {
      return EXPIRED_DATA_MESSAGE;
    }
    return inlineFormatIO(value);
  }

  if (prop === 'status') {
    const status = value as WorkflowRun['status'] | Step['status'];
    const colorFunc =
      STATUS_COLORS[status] ?? ((formatted: string) => formatted);
    const formattedStatus = displaySettings?.abbreviateStatus
      ? formatStatusAbbrev(status, true)
      : status;
    return colorFunc(formattedStatus);
  }

  if (prop === 'eventData') {
    return truncateString(stringifyJSON(value));
  }

  if (prop === 'hasResponse') {
    return value ? chalk.green('true') : chalk.gray('false');
  }

  if (value instanceof Date) {
    return formatTableTimestamp(value, opts, displaySettings);
  }

  return value;
};

const getVisibleProps = (
  props: string[],
  displaySettings: ReturnType<typeof getDisplaySettings>
): string[] => {
  if (displaySettings.hideCompletedAt) {
    return props.filter((prop) => prop !== 'completedAt');
  }
  return props;
};

const showTable = (
  data: Record<string, unknown>[],
  props: string[],
  opts: InspectCLIOptions = {}
) => {
  // Get display settings based on terminal width
  const terminalWidth = getTerminalWidth();
  const displaySettings = getDisplaySettings(
    terminalWidth,
    opts.withData || false,
    props.includes('runName')
  );

  // Filter out completedAt column if needed
  const visibleProps = getVisibleProps(props, displaySettings);

  // Update truncate length for IO fields
  const originalTruncateLength = TABLE_TRUNCATE_IO_LENGTH;
  TABLE_TRUNCATE_IO_LENGTH = displaySettings.dataFieldWidth;

  // Show status legend if using abbreviated status
  if (
    data.length > 0 &&
    displaySettings.abbreviateStatus &&
    visibleProps.includes('status')
  ) {
    showStatusLegend();
  }

  // Create header mapping for abbreviated status
  const headerMap: Record<string, string> = {};
  if (displaySettings.abbreviateStatus && visibleProps.includes('status')) {
    headerMap['status'] = 'S';
  }

  // Add a blank line before any table
  const table = new Table();
  if (data && data.length === 0) {
    logger.warn('No data found for this query and resource.\n');
    for (const prop of visibleProps) {
      const header = headerMap[prop] || prop;
      table.cell(header, 'N/A');
    }
    table.newRow();
    // Restore original truncate length
    TABLE_TRUNCATE_IO_LENGTH = originalTruncateLength;
    return table.toString();
  } else if (!data) {
    logger.warn('Expecting an array of data, but got null.\n');
  }
  logger.log('');
  for (const item of data) {
    for (const prop of visibleProps) {
      const header = headerMap[prop] || prop;
      const value = item[prop];
      table.cell(
        header,
        formatTableValue(prop, value, opts, displaySettings, item)
      );
    }
    table.newRow();
  }

  // Restore original truncate length
  TABLE_TRUNCATE_IO_LENGTH = originalTruncateLength;
  return table.toString();
};

const showJson = (data: unknown) => {
  const json = stringifyJSON(data, 2);
  process.stdout.write(`${json}\n`);
};

/**
 * Defensively evaluate `World.describeRun` for one run row.
 *
 * The interface contract says implementations are pure and must not
 * throw, but it is an external extension point, so the CLI does not
 * trust that: a throwing implementation contributes no fields instead
 * of crashing the command. Keys that already exist on the run row are
 * dropped so a world can never overwrite canonical fields (`status`,
 * `runId`, ...) in inspect output.
 */
const safeWorldFields = async (
  describeRun: NonNullable<World['describeRun']>,
  row: Record<string, unknown>
): Promise<Record<string, string | null>> => {
  let fields: Record<string, string | null> | null;
  try {
    // The hook may be sync or async; a rejection is treated the same as
    // a throw: no fields.
    fields = await describeRun(row);
  } catch {
    return {};
  }
  if (!fields) return {};
  const safe: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!(key in row)) {
      safe[key] = value;
    }
  }
  return safe;
};

/**
 * JSON output for the listings that print a bare array (steps, events,
 * sleeps). The array shape is a published contract, so the next page's
 * cursor goes to stderr instead of into the output: without it a script
 * could not get past the first page, since `--interactive` does not apply
 * to `--json`.
 */
const showJsonArrayPage = <T>(page: PageData<T>) => {
  showJson(page.data);
  if (page.hasMore) {
    logger.warn(moreResultsMessage(page, { supportsAll: true, json: true }));
  }
};

/**
 * Fetch the page `--cursor` names, or with `--all` every page from it on.
 */
const fetchListing = <T>(
  fetchPage: (cursor: string | undefined) => Promise<PageData<T>>,
  opts: InspectCLIOptions
): Promise<PageData<T>> =>
  opts.all
    ? fetchAllPages(fetchPage, opts.cursor)
    : fetchPage(opts.cursor || undefined);

const showJsonPage = <T>(page: PageData<T>) => {
  showJson({
    data: page.data,
    cursor: page.cursor,
    hasMore: page.hasMore,
    ...(page.pageInfo ? { pageInfo: page.pageInfo } : {}),
  });
};

/**
 * In tables, we want to show a shorter timestamp, YYYY-MM-DD HH:MM:SS
 */
const formatTableTimestamp = (
  value: Date,
  opts: InspectCLIOptions = {},
  displaySettings?: ReturnType<typeof getDisplaySettings>
) => {
  // Format ISO time without T and Z
  const isoTime = formatISODate(value);

  // Show relative time only if:
  // - Not in CI mode
  // - Display settings allow it (based on terminal width)
  // - withData is disabled (more space available)
  // - Not in JSON mode
  // - disableRelativeDates is not set
  const shouldShowRelative =
    !isCI() &&
    displaySettings?.showRelativeDates !== false &&
    !opts.withData &&
    !opts.json &&
    !opts.disableRelativeDates;

  if (shouldShowRelative) {
    const relative = formatRelativeTime(value, new Date());
    return `${isoTime} (${relative})`;
  }

  return isoTime;
};

const truncateString = (
  str: string,
  maxLength: number = TABLE_TRUNCATE_IO_LENGTH
) => {
  return str && str.length > maxLength
    ? `${str.substring(0, maxLength)}...`
    : str;
};

const truncateIdToLastChars = (id: string, chars: number = 4): string => {
  if (!id || id.length <= chars) return id;
  return `...${id.substring(id.length - chars)}`;
};

/**
 * The command that reads one stream. A stream name is scoped to its run
 * (`world.streams.get(runId, name)`), so `--runId` is part of it; the hint
 * used to leave it out and the command it suggested failed.
 */
const streamCommand = (runId: string | undefined) =>
  `workflow inspect stream <stream-id> --runId=${runId ?? '<run-id>'}`;

/**
 * The command that shows one event. Event ids are slots within their run
 * (`evnt_<position>`), so the lookup is `world.events.get(runId, eventId)`.
 */
const eventCommand = (runId: string | undefined) =>
  `workflow inspect event <event-id> --runId=${runId ?? '<run-id>'}`;

/**
 * The command that shows one step. Step ids are unique within a run, and
 * the lookup is `world.steps.get(runId, stepId)`.
 */
const stepCommand = (runId: string | undefined) =>
  `workflow inspect step <step-id> --runId=${runId ?? '<run-id>'}`;

/**
 * The command that shows one item of `resource`. Items whose ids are scoped
 * to a run need `--runId` in it.
 */
const detailCommand = (resource: string, runId: string | undefined) =>
  resource === 'event'
    ? eventCommand(runId)
    : resource === 'step'
      ? stepCommand(runId)
      : `workflow inspect ${resource} <${resource}-id>`;

const showInspectInfoBox = (resource: string, runId?: string) => {
  const article = /^[aeiou]/.test(resource) ? 'an' : 'a';
  logger.info(
    `To view details for ${article} ${resource}, use \`${detailCommand(resource, runId)}\``
  );
  logger.info(
    `To view the content of any stream, use \`${streamCommand(runId)}\``
  );
};

const EXPIRED_DATA_MESSAGE = chalk.gray('<data expired>');

/**
 * Checks if a run has expired data storage (run-level expiredAt field).
 * Only returns true when `expiredAt` is in the past.
 */
export const hasExpiredData = (run: WorkflowRun): boolean => {
  return (
    'expiredAt' in run &&
    run.expiredAt != null &&
    new Date(run.expiredAt) < new Date()
  );
};

/**
 * Checks if any data field in a hydrated resource has been replaced with an
 * expired placeholder. Works for runs, steps, hooks, and events, unlike
 * `hasExpiredData` which only checks the run-level `expiredAt` field.
 */
const hasExpiredFields = (resource: Record<string, unknown>): boolean => {
  return ['input', 'output', 'error', 'metadata'].some((key) =>
    isExpiredRef(resource[key])
  );
};

/**
 * Takes hydrated step/workflow input/output and serializes it for inline display.
 */
const inlineFormatIO = <T>(io: T, topLevel: boolean = true): string => {
  const type = typeof io;
  let value = '';
  if (io === undefined) {
    value = '<empty>';
  } else if (io === null) {
    value = '<null>';
  } else if (isEncryptedRef(io)) {
    value = chalk.dim.yellow('\u{1F512} Encrypted');
  } else if (isExpiredRef(io)) {
    value = chalk.gray('<data expired>');
  } else if (io && Array.isArray(io)) {
    if (io.length === 0) {
      value = '<empty>';
    } else {
      const stringified = io
        .map((item) => inlineFormatIO(item, false))
        .join(',');
      if (stringified.length > TABLE_TRUNCATE_IO_LENGTH && topLevel) {
        value = chalk.yellow(`${io.length} args`);
      } else {
        value = stringified;
      }
    }
  } else if (type === 'object') {
    if (io instanceof Date) {
      value = io.toISOString();
    } else {
      value = truncateString(stringifyJSON(io));
    }
  } else if (['string', 'number', 'boolean', 'bigint'].includes(type)) {
    if (isStreamId(io as string)) {
      value = io.toString();
    } else if (type === 'string' && (io as string).includes('strm_')) {
      value = io as string;
    } else {
      value = truncateString(String(io));
    }
  } else {
    value = `<${type}>`;
  }
  return value;
};

/**
 * List views surface metadata only. When the active backend exposes the
 * optional `world.analytics` read namespace we read list pages from it
 * (metadata-only, no payload resolution); otherwise we fall back to the
 * runtime storage APIs with `resolveData: 'none'`.
 *
 * `--withData` forces the runtime path so payloads can be resolved into the
 * table. It is deprecated for list views: view payloads per-resource with
 * `workflow inspect <resource> <id>`.
 */
const warnWithDataDeprecatedForList = (singular: string): void => {
  logger.warn(
    `'--withData' is deprecated for list views and will be removed in a future release. Use 'workflow inspect ${singular} <id>' to view payloads for a single ${singular}.`
  );
};

export const listRuns = async (world: World, opts: InspectCLIOptions = {}) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.stepId || opts.runId) {
    logger.warn(
      'Filtering by step-id or run-id is not supported in list calls, ignoring filter.'
    );
  }

  if (opts.withData) {
    warnWithDataDeprecatedForList('run');
    // --withData lists from storage, which on the Vercel World would also
    // emit the SDK's `world.runs.list()` deprecation warning right after this
    // one. The line above already covers it, so count it as emitted.
    markRunsListDeprecationWarned();
  }

  const useAnalytics = !opts.withData && Boolean(world.analytics);
  const resolveData = opts.withData ? 'all' : 'none';
  const status = opts.status;

  // Resolve --since/--until into an explicit listing window. Only the
  // analytics read path supports one; the runtime storage APIs have no time
  // filter. Without the flags the backend applies its default window
  // (trailing 24h on the Vercel backend).
  const timeWindow = resolveTimeWindow(opts);
  // `useAnalytics` is false either because the backend has no analytics
  // namespace or because --withData asked for payloads, which only storage
  // carries. Blaming the backend for the caller's own flag sends them
  // looking in the wrong place.
  const ignoredBecause = opts.withData
    ? 'ignored with --withData, which reads payloads from storage'
    : 'ignored by this backend, which has no analytics read path';
  if (opts.attributes && !useAnalytics) {
    logger.warn(`--attribute is ${ignoredBecause}.`);
  }
  if (timeWindow && !useAnalytics) {
    logger.warn(`--since/--until are ${ignoredBecause}.`);
  }

  // The runs table shows a workflow's short name; the backends match the
  // full one. A full name costs no request here.
  let workflowName: string | undefined;
  try {
    workflowName = await resolveWorkflowNameFilter(world, opts.workflowName, {
      useAnalytics,
      timeWindow,
    });
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }

  // Determine which props to show based on withData flag
  const baseProps = opts.withData
    ? WORKFLOW_RUN_LISTED_PROPS
    : WORKFLOW_RUN_LISTED_PROPS.filter(
        (prop) => !WORKFLOW_RUN_IO_PROPS.includes(prop)
      );

  // World-specific display fields (World.describeRun): each key the
  // world returns becomes an extra column, inserted before `status`.
  // Detached call site, so bind explicitly. `null` field values are
  // preserved (they mean "applicable but undeterminable" per the
  // interface contract), distinguishing them in JSON output from the
  // hook being absent entirely.
  const describeRun = world.describeRun?.bind(world);
  const describedKeys: string[] = [];
  const withWorldFields = async (
    rows: Record<string, unknown>[]
  ): Promise<Record<string, unknown>[]> => {
    if (!describeRun) return rows;
    // Rows evaluated concurrently so an async implementation costs one
    // await per page, not per row.
    return Promise.all(
      rows.map(async (row) => {
        const fields = await safeWorldFields(describeRun, row);
        for (const key of Object.keys(fields)) {
          if (!describedKeys.includes(key)) describedKeys.push(key);
        }
        return { ...row, ...fields };
      })
    );
  };
  const propsFor = (baseList: (keyof WorkflowRun)[]): string[] => {
    const list: string[] = [...baseList];
    list.splice(list.indexOf('status'), 0, ...describedKeys);
    return list;
  };

  const fetchRunsPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    const pagination = {
      sortOrder: opts.sort || 'desc',
      cursor,
      limit: opts.limit || DEFAULT_PAGE_SIZE,
    };
    if (useAnalytics && world.analytics) {
      const runs = await world.analytics.runs.list({
        workflowName,
        status,
        ...(opts.attributes ? { attributes: opts.attributes } : {}),
        ...(timeWindow ?? {}),
        pagination,
      });
      return {
        data: await withWorldFields(
          runs.data as unknown as Record<string, unknown>[]
        ),
        cursor: runs.cursor,
        hasMore: runs.hasMore,
        pageInfo: getPageInfo(runs),
      };
    }
    const runs = await world.runs.list({
      workflowName,
      status,
      pagination,
      resolveData,
    });
    const data = await Promise.all(
      runs.data.map((r) => hydrateResourceIO(r, resolveKey))
    );
    return {
      data: await withWorldFields(data as unknown as Record<string, unknown>[]),
      cursor: runs.cursor,
      hasMore: runs.hasMore,
      pageInfo: getPageInfo(runs),
    };
  };

  // For JSON output, fetch once and return
  if (opts.json) {
    try {
      const page = await fetchRunsPage(opts.cursor);
      showJsonPage(page);
      return;
    } catch (error) {
      if (handleApiError(error, opts.backend)) {
        process.exit(1);
      }
      throw error;
    }
  }

  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    fetchPage: async (cursor) => {
      try {
        return await fetchRunsPage(cursor);
      } catch (error) {
        if (handleApiError(error, opts.backend)) {
          process.exit(1);
        }
        throw error;
      }
    },
    displayPage: async (runs) => {
      logger.log(showTable(runs, propsFor(baseProps), opts));
    },
  });
};

/**
 * The newest (or, with `--sort asc`, oldest) run on the analytics read path.
 *
 * Without a window the listing covers its default (the trailing 24 hours on
 * Vercel), so when that finds nothing, or `--sort asc` asks for the oldest
 * run, it reads once more over the plan's window. That read starts a minute
 * after the window start the first response reports (see
 * `planWindowStartFromResponse`), so it misses a run that started in the
 * window's first minute. If the backend still rejects the window as outside
 * the plan, the first read's answer stands rather than failing the command.
 * A World without a plan window (Local) reads everything the first time.
 */
async function recentAnalyticsRun(
  analytics: NonNullable<World['analytics']>,
  sortOrder: 'asc' | 'desc'
): Promise<{ runId: string } | undefined> {
  const pagination = { limit: 1, sortOrder } as const;
  const first = await analytics.runs.list({ pagination });
  const run = first.data[0];
  if (run && sortOrder !== 'asc') return run;
  const planStart = planWindowStartFromResponse(first);
  if (!planStart) return run;
  try {
    const wider = await analytics.runs.list({
      startTime: planStart,
      endTime: new Date().toISOString(),
      pagination,
    });
    return wider.data[0] ?? run;
  } catch (error) {
    if (isObservabilityUpgradeRequiredError(error)) return run;
    throw error;
  }
}

/**
 * The newest (or, with `--sort asc`, oldest) run, for commands that default
 * to it when no run ID is given. Callers read only its `runId`.
 *
 * Reads through `world.analytics` when the World has it (see
 * {@link recentAnalyticsRun}): on the Vercel World, `runs.list` calls the
 * deprecated `GET /v2/runs`. Analytics can trail a run that has only just
 * started by a few seconds, so the chosen run ID is logged. Worlds without
 * analytics (such as Postgres) read storage.
 */
export const getRecentRun = async (
  world: World,
  opts: InspectCLIOptions = {}
): Promise<{ runId: string } | undefined> => {
  const sortOrder = opts.sort || 'desc';
  try {
    const run = world.analytics
      ? await recentAnalyticsRun(world.analytics, sortOrder)
      : (
          await world.runs.list({
            pagination: { limit: 1, sortOrder },
            resolveData: 'none', // Don't need data when getting only the ID
          })
        ).data[0];
    if (run) {
      logger.warn(
        `No runId provided, using the ${sortOrder === 'asc' ? 'oldest' : 'latest'} run instead: ${run.runId}`
      );
    }
    return run;
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

export const showRun = async (
  world: World,
  runId: string,
  opts: InspectCLIOptions = {}
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.withData) {
    logger.warn('`withData` flag is ignored when showing individual resources');
  }
  try {
    const run = await world.runs.get(runId, { resolveData: 'all' });
    const hydrated = await hydrateResourceIO(run, resolveKey);
    // World-specific display fields (World.describeRun), evaluated
    // defensively; see safeWorldFields. `null` field values are kept so
    // structured output distinguishes "undeterminable" from "hook absent".
    const worldFields = world.describeRun
      ? await safeWorldFields(
          world.describeRun.bind(world),
          run as unknown as Record<string, unknown>
        )
      : undefined;
    const runWithHydratedIO =
      worldFields && Object.keys(worldFields).length > 0
        ? { ...hydrated, ...worldFields }
        : hydrated;
    if (opts.json) {
      showJson(runWithHydratedIO);
      return;
    } else {
      if (hasExpiredData(run)) {
        logger.warn(
          "This run's data (input/output/error) has expired and is no longer available."
        );
      }
      logger.log(runWithHydratedIO);
    }
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

/**
 * `inspect run <id> --usage`: the run's usage (`RunUsage`). Only Worlds that implement `analytics.usage` (world-local,
 * and world-vercel behind `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`), or the deprecated `experimental_usage`, have it;
 * elsewhere this fails rather than printing the run.
 */
export const showRunUsage = async (
  world: World,
  runId: string,
  opts: InspectCLIOptions = {}
) => {
  const onVercel = isVercelWorldTarget(
    opts.backend ?? process.env.WORKFLOW_TARGET_WORLD ?? ''
  );
  // A World written against the earlier interface has only the deprecated
  // `experimental_usage`.
  const usageApi = world.analytics?.usage ?? world.experimental_usage;
  if (!usageApi) {
    logger.error(
      onVercel
        ? 'Run usage for the Vercel backend is experimental: set WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1 to try it (the backend must support it), or run `workflow inspect run <id> --usage --backend local` against a local data directory.'
        : 'Run usage is only available for the local backend so far. Run `workflow inspect run <id> --usage --backend local` against a local data directory.'
    );
    process.exitCode = 1;
    return;
  }
  try {
    const usage = await usageApi.getRun(runId);
    if (opts.json) {
      showJson(usage);
      return;
    }
    logger.log(
      formatRunUsageText(usage, {
        color: usageTextColor(),
        pricing: onVercel,
      })
    );
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

export const listSteps = async (
  world: World,
  opts: InspectCLIOptions = {
    runId: undefined,
  }
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported in list calls, ignoring filter.'
    );
  }
  if (opts.workflowName) {
    logger.warn(
      'Filtering by workflow-name is not supported for steps, ignoring filter.'
    );
  }

  const runId = opts.runId
    ? opts.runId
    : (await getRecentRun(world, opts))?.runId;
  if (!runId) {
    logger.error('No run found.');
    return;
  }

  if (opts.withData) {
    warnWithDataDeprecatedForList('step');
  }

  const useAnalytics = !opts.withData && Boolean(world.analytics);
  const resolveData = opts.withData ? 'all' : 'none';

  // Determine which props to show based on withData flag
  const props = opts.withData
    ? STEP_LISTED_PROPS
    : STEP_LISTED_PROPS.filter((prop) => !STEP_IO_PROPS.includes(prop));

  // The read path that served the first page. Every later page follows a
  // cursor that path issued, so it must go back to the same one: when
  // analytics had no rows yet and the first page came from storage, page two
  // used to send that storage cursor to analytics.
  let source: 'analytics' | 'storage' | undefined;
  const fetchStepsPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    logger.debug(`Fetching steps for run ${runId}`);
    const pagination = {
      sortOrder: opts.sort || 'desc',
      cursor,
      limit: opts.limit || DEFAULT_PAGE_SIZE,
    };
    if (source !== 'storage' && useAnalytics && world.analytics) {
      const steps = await world.analytics.steps.list({ runId, pagination });
      const page = {
        data: steps.data as unknown as Record<string, unknown>[],
        cursor: steps.cursor,
        hasMore: steps.hasMore,
        pageInfo: getPageInfo(steps),
      };
      if (
        source === 'analytics' ||
        cursor ||
        page.data.length > 0 ||
        page.hasMore
      ) {
        source = 'analytics';
        return page;
      }
      logger.debug(
        `No analytics steps found for run ${runId}; falling back to storage`
      );
    }
    source = 'storage';
    const stepChunks = await world.steps.list({
      runId,
      pagination,
      resolveData,
    });
    const data = await Promise.all(
      stepChunks.data.map((s) => hydrateResourceIO(s, resolveKey))
    );
    return {
      data: data as unknown as Record<string, unknown>[],
      cursor: stepChunks.cursor,
      hasMore: stepChunks.hasMore,
      pageInfo: getPageInfo(stepChunks),
      // A new invocation given this cursor would send it to analytics.
      cursorReusable: !useAnalytics,
    };
  };

  // For JSON output, fetch once (or every page with --all) and return
  if (opts.json) {
    try {
      showJsonArrayPage(await fetchListing(fetchStepsPage, opts));
      return;
    } catch (error) {
      if (handleApiError(error, opts.backend)) {
        process.exit(1);
      }
      throw error;
    }
  }

  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    all: opts.all,
    supportsAll: true,
    fetchPage: async (cursor) => {
      try {
        return await fetchStepsPage(cursor);
      } catch (error) {
        if (handleApiError(error, opts.backend)) {
          process.exit(1);
        }
        throw error;
      }
    },
    displayPage: async (steps) => {
      logger.log(showTable(steps, props, opts));
      showInspectInfoBox('step', runId);
    },
  });
};

export const showStep = async (
  world: World,
  stepId: string,
  opts: InspectCLIOptions = {}
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.withData) {
    logger.warn('`withData` flag is ignored when showing individual resources');
  }
  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported in get calls, ignoring filter.'
    );
  }

  // No fallback to the latest run: a step id names a step within its own
  // run, and looking it up in another one reported "Step ... in run <other>
  // not found". The command rejects this before backend setup; kept for
  // direct callers.
  const runId = opts.runId;
  if (!runId) {
    logger.error(
      `run-id is required for showing a step: a step id names a step within its run. Usage: \`${stepCommand(undefined)}\``
    );
    process.exitCode = 1;
    return;
  }

  try {
    const step = await world.steps.get(runId, stepId, {
      resolveData: 'all',
    });
    const stepWithHydratedIO = await hydrateResourceIO(step, resolveKey);
    if (opts.json) {
      showJson(stepWithHydratedIO);
      return;
    } else {
      if (
        hasExpiredFields(
          stepWithHydratedIO as unknown as Record<string, unknown>
        )
      ) {
        logger.warn(
          "This step's data (input/output/error) has expired and is no longer available."
        );
      }
      logger.log(stepWithHydratedIO);
    }
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

export const showStream = async (
  world: World,
  streamId: string,
  opts: InspectCLIOptions = {}
) => {
  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported when showing a stream, ignoring filter.'
    );
  }
  if (!opts.runId) {
    // The command rejects this before backend setup; kept for direct callers.
    throw new Error(
      `--runId is required when showing a stream. Usage: \`${streamCommand(undefined)}\``
    );
  }
  const rawStream = await world.streams.get(opts.runId, streamId);

  // Only resolve the encryption key when --decrypt is passed and --run is provided.
  // The run is read for its deploymentId (needed for API-based key
  // resolution), metadata only: its payloads play no part in the lookup.
  let encryptionKey: EncryptionKeyParam;
  if (opts.decrypt && opts.runId) {
    encryptionKey = (async () => {
      if (!world.getEncryptionKeyForRun) return undefined;
      const runId = opts.runId!;
      const { deploymentId } = await world.runs.get(runId, {
        resolveData: 'none',
      });
      const rawKey = await world.getEncryptionKeyForRun(runId, {
        deploymentId,
      });
      // Full capability, so sealed ('encp') stream frames written by other
      // runs are readable too, not just the run's own symmetric frames.
      return rawKey ? await deriveRunPayloadKeys(rawKey) : undefined;
    })();
  } else if (opts.decrypt && !opts.runId) {
    logger.warn(
      'Cannot decrypt stream content without a run ID. Use --run=<run-id> with --decrypt.'
    );
  }

  // Deserialize the stream to get JavaScript objects
  const revivers = getExternalRevivers(
    globalThis,
    [],
    opts.runId ?? '',
    encryptionKey
  );
  const transform = getDeserializeStream(revivers, encryptionKey);
  const stream = rawStream.pipeThrough(transform);

  logger.info('Streaming to stdout, press CTRL+C to abort.');
  logger.info(
    'Use --json to output the stream as newline-delimited JSON without info logs.\n'
  );
  await streamToConsole(stream, streamId, opts);
};

/**
 * Show one event of a run, with its payload resolved.
 *
 * The command used to reject an event id ("Event-ID is not supported"),
 * though the events table hint suggested `inspect event <id>`. Every World
 * implements `events.get(runId, eventId)`.
 */
export const showEvent = async (
  world: World,
  eventId: string,
  opts: InspectCLIOptions = {}
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.withData) {
    logger.warn('`withData` flag is ignored when showing individual resources');
  }
  if (opts.stepId || opts.hookId) {
    logger.warn(
      'Filtering by step-id or hook-id is not supported when showing an event, ignoring filter.'
    );
  }
  if (!opts.runId) {
    // The command rejects this before backend setup; kept for direct callers.
    logger.error(
      `run-id is required for showing an event: an event id names a slot in its run. Usage: \`${eventCommand(undefined)}\``
    );
    process.exitCode = 1;
    return;
  }

  try {
    const event = await world.events.get(opts.runId, eventId, {
      resolveData: 'all',
    });
    const hydrated = await hydrateResourceIO(event, resolveKey);
    if (opts.json) {
      showJson(hydrated);
      return;
    }
    logger.log(hydrated);
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

/**
 * Listing streams only lists available stream IDs based on run/step passed,
 * and doesn't read any data from the streams.
 */
export const listStreamsByRunId = async (
  world: World,
  opts: InspectCLIOptions = {}
) => {
  if (opts.withData) {
    logger.warn('`withData` flag is ignored when listing streams');
  }
  if (opts.workflowName) {
    logger.warn(
      'Filtering by workflow-name is not supported for streams, ignoring filter.'
    );
  }
  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported for streams, ignoring filter.'
    );
  }

  let runId = opts.runId;
  if (!runId) {
    logger.warn(
      'No run-id provided. Listing streams for latest run instead.',
      'Use --run=<run-id> to filter streams by run.'
    );
    const run = await getRecentRun(world, opts);
    if (!run) {
      logger.warn('No runs found.');
      return;
    }
    runId = run.runId;
  }

  try {
    const streamIds = await world.streams.list(runId);
    const matchingStreams = streamIds.map((streamId) => ({
      runId,
      streamId,
    }));

    if (opts.json) {
      showJson(matchingStreams);
      return;
    }
    logger.log(showTable(matchingStreams, ['runId', 'streamId']));
    if (matchingStreams.length > 0) {
      logger.info(
        `To view the content of a stream, use \`${streamCommand(runId)}\``
      );
    }
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

export const listEvents = async (
  world: World,
  opts: InspectCLIOptions = {}
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);
  if (opts.workflowName) {
    logger.warn(
      'Filtering by workflow-name is not supported for events, ignoring filter.'
    );
  }

  const runId = opts.runId ?? (await getRecentRun(world, opts))?.runId;
  if (!runId) {
    logger.error('No run found.');
    return;
  }

  if (opts.withData) {
    warnWithDataDeprecatedForList('event');
  }

  const useAnalytics = !opts.withData && Boolean(world.analytics);
  const correlationIdFilter = opts.hookId || opts.stepId;

  // Determine which props to show based on withData flag
  const props = opts.withData
    ? EVENT_LISTED_PROPS
    : EVENT_LISTED_PROPS.filter((prop) => !EVENT_IO_PROPS.includes(prop));

  // Pinned after the first page, as in listSteps: later pages follow that
  // page's cursor and must go to the read path that issued it.
  let source: 'analytics' | 'storage' | undefined;
  const fetchEventsPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    logger.debug(`Fetching events for run ${runId}`);
    const pagination = {
      sortOrder: opts.sort || 'desc',
      cursor,
      limit: opts.limit || DEFAULT_PAGE_SIZE,
    };
    if (source !== 'storage' && useAnalytics && world.analytics) {
      const events = await world.analytics.events.list({
        runId,
        correlationId: correlationIdFilter,
        pagination,
      });
      const page = {
        data: events.data as unknown as Record<string, unknown>[],
        cursor: events.cursor,
        hasMore: events.hasMore,
        pageInfo: getPageInfo(events),
      };
      if (
        source === 'analytics' ||
        cursor ||
        page.data.length > 0 ||
        page.hasMore
      ) {
        source = 'analytics';
        return page;
      }
      logger.debug(
        `No analytics events found for run ${runId}; falling back to storage`
      );
    }
    source = 'storage';
    const result = await world.events.list({
      runId,
      pagination,
      resolveData: opts.withData ? 'all' : 'none',
    });
    const filtered = correlationIdFilter
      ? result.data.filter((e) => e.correlationId === correlationIdFilter)
      : result.data;
    const data = await Promise.all(
      filtered.map((e) => hydrateResourceIO(e, resolveKey))
    );
    return {
      data: data as unknown as Record<string, unknown>[],
      cursor: result.cursor,
      hasMore: result.hasMore,
      pageInfo: getPageInfo(result),
      // A new invocation given this cursor would send it to analytics.
      cursorReusable: !useAnalytics,
    };
  };

  // For JSON output, fetch once (or every page with --all) and return
  if (opts.json) {
    try {
      showJsonArrayPage(await fetchListing(fetchEventsPage, opts));
      return;
    } catch (error) {
      if (handleApiError(error, opts.backend)) {
        process.exit(1);
      }
      throw error;
    }
  }

  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    all: opts.all,
    supportsAll: true,
    fetchPage: async (cursor) => {
      try {
        return await fetchEventsPage(cursor);
      } catch (error) {
        if (handleApiError(error, opts.backend)) {
          process.exit(1);
        }
        throw error;
      }
    },
    displayPage: async (events) => {
      logger.log(showTable(events, props, opts));
      showInspectInfoBox('event', runId);
    },
  });
};

export const listHooks = async (world: World, opts: InspectCLIOptions = {}) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.workflowName) {
    logger.warn(
      'Filtering by workflow-name is not supported for hooks, ignoring filter.'
    );
  }
  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported for hooks, ignoring filter.'
    );
  }

  const runId = opts.runId;
  const resolveData = opts.withData ? 'all' : 'none';
  // Hooks always read from the runtime storage API. Unlike runs/steps/events,
  // the analytics read path omits `ownerId` (and the secret hook token used by
  // resume/copy-token surfaces), so hook listing stays on the canonical APIs.
  const fetchHooksPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    if (!runId) {
      logger.debug('Fetching all hooks');
    } else {
      logger.debug(`Fetching hooks for run ${runId}`);
    }
    const pagination = {
      sortOrder: opts.sort || 'desc',
      cursor,
      limit: opts.limit || DEFAULT_PAGE_SIZE,
    };
    const hooks = await world.hooks.list({ runId, pagination, resolveData });
    const data = await Promise.all(
      hooks.data.map((h) => hydrateResourceIO(h, resolveKey))
    );
    return {
      data: data as unknown as Record<string, unknown>[],
      cursor: hooks.cursor,
      hasMore: hooks.hasMore,
      pageInfo: getPageInfo(hooks),
    };
  };

  // For JSON output, fetch once and return
  if (opts.json) {
    try {
      const page = await fetchHooksPage(opts.cursor);
      showJsonPage(page);
      return;
    } catch (error) {
      if (handleApiError(error, opts.backend)) {
        process.exit(1);
      }
      throw error;
    }
  }

  // Setup pagination with new mechanism
  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    fetchPage: async (cursor) => {
      try {
        return await fetchHooksPage(cursor);
      } catch (error) {
        if (handleApiError(error, opts.backend)) {
          process.exit(1);
        }
        throw error;
      }
    },
    displayPage: async (hooks) => {
      logger.log(showTable(hooks, HOOK_LISTED_PROPS, opts));
      showInspectInfoBox('hook', runId);
    },
  });
};

export const showHook = async (
  world: World,
  hookId: string,
  opts: InspectCLIOptions = {}
) => {
  const resolveKey = createResolver(world, opts?.decrypt ?? false);

  if (opts.withData) {
    logger.warn('`withData` flag is ignored when showing individual resources');
  }
  try {
    const hook = await world.hooks.get(hookId, {
      resolveData: 'all',
    });
    const hydratedHook = await hydrateResourceIO(hook, resolveKey);
    if (opts.json) {
      showJson(hydratedHook);
      return;
    } else {
      if (
        hasExpiredFields(hydratedHook as unknown as Record<string, unknown>)
      ) {
        logger.warn(
          "This hook's data (metadata) has expired and is no longer available."
        );
      }
      logger.log(hydratedHook);
    }
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

/**
 * List waits/sleeps via the analytics read path. The analytics wait shape is
 * keyed by `waitId`/`status` rather than the `correlationId`/`eventId` columns
 * reconstructed from the event stream in the fallback path.
 */
const listSleepsViaAnalytics = async (
  analytics: NonNullable<World['analytics']>,
  opts: InspectCLIOptions
): Promise<void> => {
  const fetchSleepsPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    const waits = await analytics.waits.list({
      runId: opts.runId as string,
      pagination: {
        sortOrder: opts.sort || 'desc',
        cursor,
        limit: opts.limit || DEFAULT_PAGE_SIZE,
      },
    });

    return {
      data: waits.data as unknown as Record<string, unknown>[],
      cursor: waits.cursor,
      hasMore: waits.hasMore,
      pageInfo: getPageInfo(waits),
    };
  };

  if (opts.json) {
    showJsonArrayPage(await fetchListing(fetchSleepsPage, opts));
    return;
  }

  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    all: opts.all,
    supportsAll: true,
    fetchPage: fetchSleepsPage,
    displayPage: async (waits) => {
      logger.log(
        showTable(
          waits,
          ['waitId', 'status', 'createdAt', 'resumeAt', 'completedAt'],
          { ...opts, disableRelativeDates: true }
        )
      );
    },
  });
};

export const listSleeps = async (
  world: World,
  opts: InspectCLIOptions = {}
) => {
  if (!opts.runId) {
    logger.error(
      'run-id is required for listing sleeps. Usage: `workflow inspect sleeps --runId=<id>`'
    );
    process.exit(1);
  }

  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported for sleeps, ignoring filter.'
    );
  }
  if (opts.workflowName) {
    logger.warn(
      'Filtering by workflow-name is not supported for sleeps, ignoring filter.'
    );
  }
  if (opts.withData) {
    logger.warn('`withData` flag is ignored when listing sleeps');
  }

  // Prefer the analytics read path, and degrade to the event log when it is
  // merely unavailable. The sibling listings do not degrade — they choose a
  // path up front and route failures to `handleApiError` — but sleeps is the
  // only one whose fallback reconstructs the same answer from events, so
  // there is something to degrade *to* here.
  //
  // `reportActionableApiError` covers the classes that must be reported
  // rather than degraded, because retrying against storage would replace an
  // actionable message with a silent one: an invalid argument, which either
  // path rejects identically, and a plan or access failure, whose message
  // tells the caller what to do. Everything else is an availability failure,
  // which is what the fallback is for.
  //
  // Only a whole-listing failure reaches this catch, so the fallback cannot
  // reprint under a partial table: the non-interactive and JSON paths fetch
  // exactly one page, or with `--all` every page before printing any, and
  // under `--interactive` pages after the first are fetched inside the
  // keypress listener, whose rejection never lands here.
  if (world.analytics) {
    try {
      await listSleepsViaAnalytics(world.analytics, opts);
      return;
    } catch (error) {
      if (reportActionableApiError(error, opts.backend)) {
        process.exitCode = 1;
        return;
      }
      logger.warn(
        `Analytics read failed, falling back to the event log: ${errorMessage(error)}`
      );
    }
  }

  try {
    // Fetch the run's events with resolveData='all' to get wait eventData:
    // the first 1000, or with --all every one.
    const runId = opts.runId;
    const fetchEventsPage = (cursor: string | undefined) =>
      world.events.list({
        runId,
        pagination: {
          sortOrder: opts.sort || 'desc',
          limit: 1000,
          cursor,
        },
        resolveData: 'all',
      });
    const events = opts.all
      ? await fetchAllPages(fetchEventsPage)
      : await fetchEventsPage(undefined);

    // Show info message if there might be more sleeps
    if (events.hasMore) {
      logger.info(
        'Warning: This run has more than 1000 events. Some sleeps might not be shown. Pass --all to read every event.'
      );
    }

    // Group wait events by correlationId
    const waitEventsByCorrelation = new Map<string, Event[]>();
    for (const event of events.data) {
      if (isWaitEventType(event.eventType) && event.correlationId) {
        const existing = waitEventsByCorrelation.get(event.correlationId) ?? [];
        existing.push(event);
        waitEventsByCorrelation.set(event.correlationId, existing);
      }
    }

    if (waitEventsByCorrelation.size === 0) {
      logger.warn('No sleeps found for this run.');
      if (opts.json) {
        showJson([]);
      } else {
        logger.log(
          showTable([] as Record<string, unknown>[], WAIT_LISTED_PROPS, {
            ...opts,
            disableRelativeDates: true,
          })
        );
      }
      return;
    }

    // Build sleeps from grouped wait events
    const sleeps: Sleep[] = [];
    for (const [correlationId, correlationEvents] of waitEventsByCorrelation) {
      // Stitch up wait_created and wait_completed events
      const waitCreated = correlationEvents.find(
        (e: Event) => e.eventType === 'wait_created'
      );
      const waitCompleted = correlationEvents.find(
        (e: Event) => e.eventType === 'wait_completed'
      );

      if (waitCreated) {
        const sleep: Sleep = {
          correlationId,
          runId: waitCreated.runId,
          eventId: waitCreated.eventId,
          createdAt: waitCreated.createdAt,
          resumeAt:
            // A run whose data was deleted lists its events without
            // `eventData`.
            waitCreated.eventType === 'wait_created'
              ? waitCreated.eventData?.resumeAt
              : undefined,
          completedAt: waitCompleted?.createdAt,
        };
        sleeps.push(sleep);
      }
    }

    // Sort sleeps by createdAt
    sleeps.sort((a, b) => {
      const timeA = a.createdAt.getTime();
      const timeB = b.createdAt.getTime();
      return opts.sort === 'asc' ? timeA - timeB : timeB - timeA;
    });

    if (opts.json) {
      showJson(sleeps);
      return;
    }

    logger.log(
      showTable(
        sleeps as unknown as Record<string, unknown>[],
        WAIT_LISTED_PROPS,
        { ...opts, disableRelativeDates: true }
      )
    );
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }
};

const ATTRIBUTE_LISTED_PROPS = [
  'key',
  'runCount',
  'firstSeenAt',
  'lastSeenAt',
] as const;

/**
 * List the distinct attribute keys recorded on this project's runs, with how
 * many runs carry each and when it was first and last seen.
 *
 * Analytics-only: the storage APIs have no cross-run attribute index, so
 * there is nothing to fall back to. Pair it with
 * `inspect runs --attribute key=value` to go from discovering a key to
 * filtering by it.
 */
export const listAttributes = async (
  world: World,
  opts: InspectCLIOptions = {}
) => {
  if (!world.analytics) {
    logger.error(
      'Listing attributes requires a backend with the analytics read path; this backend does not provide one.'
    );
    process.exitCode = 1;
    return;
  }
  const analytics = world.analytics;

  // Attribute keys are a per-tenant index, not a per-resource one: the
  // listing takes a workflow name and a time window and nothing else. Every
  // other selector below parses fine and describes a filter this listing
  // cannot apply, so saying so beats returning the full table as if it had
  // been narrowed. `--status` is the likely one to be typed here, since
  // filtering runs by attribute and status together is a documented
  // combination.
  if (opts.status) {
    logger.warn(
      'Filtering by status is not supported for attributes, ignoring filter.'
    );
  }
  if (opts.runId) {
    logger.warn(
      'Filtering by run-id is not supported for attributes, ignoring filter.'
    );
  }
  if (opts.stepId) {
    logger.warn(
      'Filtering by step-id is not supported for attributes, ignoring filter.'
    );
  }
  if (opts.hookId) {
    logger.warn(
      'Filtering by hook-id is not supported for attributes, ignoring filter.'
    );
  }
  // Not the list-view deprecation warning the resource listings print:
  // attribute keys carry no payload to resolve, so the flag is inapplicable
  // here rather than on its way out.
  if (opts.withData) {
    logger.warn(
      '`withData` flag is ignored for attributes, which carry no payload.'
    );
  }

  const timeWindow = resolveTimeWindow(opts);

  let workflowName: string | undefined;
  try {
    workflowName = await resolveWorkflowNameFilter(world, opts.workflowName, {
      useAnalytics: true,
      timeWindow,
    });
  } catch (error) {
    if (handleApiError(error, opts.backend)) {
      process.exit(1);
    }
    throw error;
  }

  const fetchPage = async (
    cursor: string | undefined
  ): Promise<PageData<Record<string, unknown>>> => {
    const page = await analytics.attributes.list({
      workflowName,
      ...(timeWindow ?? {}),
      pagination: {
        cursor,
        limit: opts.limit || DEFAULT_PAGE_SIZE,
        // Forwarded only when asked for, unlike the time-ordered listings
        // which default to `desc`: attribute keys are ordered
        // alphabetically by the backend, and that reads better than either
        // direction imposed here.
        ...(opts.sort ? { sortOrder: opts.sort } : {}),
      },
    });
    return {
      data: page.data as unknown as Record<string, unknown>[],
      cursor: page.cursor,
      hasMore: page.hasMore,
      pageInfo: getPageInfo(page),
    };
  };

  if (opts.json) {
    try {
      showJsonPage(await fetchPage(opts.cursor));
      return;
    } catch (error) {
      if (handleApiError(error, opts.backend)) {
        process.exit(1);
      }
      throw error;
    }
  }

  await setupListPagination<Record<string, unknown>>({
    initialCursor: opts.cursor,
    interactive: opts.interactive,
    fetchPage: async (cursor) => {
      try {
        return await fetchPage(cursor);
      } catch (error) {
        if (handleApiError(error, opts.backend)) {
          process.exit(1);
        }
        throw error;
      }
    },
    displayPage: async (attributes) => {
      logger.log(showTable(attributes, [...ATTRIBUTE_LISTED_PROPS], opts));
    },
  });
};
