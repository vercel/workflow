/**
 * Interactive pagination for CLI tables
 */
import readline from 'node:readline';
import { logger } from '../config/log.js';
import { isInteractive } from './terminal-utils.js';

export interface PaginationState {
  cursor: string | null | undefined;
  hasMore: boolean;
  hasPrevious: boolean;
  currentPage: number;
  totalPages: number;
  hasMorePagesAvailable: boolean;
}

export interface PaginationCallbacks {
  onNext: () => Promise<void>;
  onPrevious: () => Promise<void>;
  onExit: () => void;
}

/**
 * Setup interactive pagination listener
 */
export const setupPaginationListener = (
  state: PaginationState,
  callbacks: PaginationCallbacks
): (() => void) => {
  if (!isInteractive()) {
    return () => {}; // No-op cleanup function
  }

  // Enable raw mode for immediate key capture
  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
  }

  const keypressHandler = async (_chunk: string, key: any) => {
    if (!key) return;

    // Handle exit
    if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
      callbacks.onExit();
      return;
    }

    // Handle next page
    if (
      (key.name === 'n' && !key.ctrl) ||
      key.name === 'right' ||
      key.name === 'down'
    ) {
      if (state.hasMore) {
        await callbacks.onNext();
      } else {
        logger.warn('No more pages available');
      }
      return;
    }

    // Handle previous page
    if (
      (key.name === 'p' && !key.ctrl) ||
      key.name === 'left' ||
      key.name === 'up'
    ) {
      // Always allow going "previous" - on first page it reloads
      await callbacks.onPrevious();
      return;
    }
  };

  process.stdin.on('keypress', keypressHandler);

  // Return cleanup function
  return () => {
    process.stdin.off('keypress', keypressHandler);
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  };
};

/**
 * Show pagination state info
 */
export const showPaginationState = (state: PaginationState) => {
  const parts: string[] = [];

  // Show page indicator
  // Use hasMorePagesAvailable to determine if there are unknown pages beyond what we've loaded
  const pageIndicator = state.hasMorePagesAvailable
    ? `Page ${state.currentPage} of ${state.totalPages}+`
    : `Page ${state.currentPage} of ${state.totalPages}`;
  parts.push(pageIndicator);

  if (state.hasPrevious) {
    parts.push('[p] Previous');
  } else {
    parts.push('[p] Reload');
  }

  if (state.hasMore) {
    parts.push('[n] Next');
  }

  parts.push('[q] Quit (or Ctrl+C)');
  logger.log(`\n${parts.join(' | ')}`);
};

/**
 * Page data structure for caching paginated results
 */
export interface PageData<T> {
  data: T[];
  cursor: string | null | undefined;
  hasMore: boolean;
  pageInfo?: AnalyticsPageInfo;
  /**
   * False when `--cursor` on a new invocation would not reach the read path
   * that produced this cursor, so printing it would hand back a cursor the
   * next call sends to the wrong backend. That is the case for a page served
   * by the storage fallback of a listing that otherwise reads analytics: a
   * new call given a cursor goes to analytics. Omitted means reusable.
   */
  cursorReusable?: boolean;
}

/**
 * Quote a value for a POSIX shell when it holds anything beyond the
 * characters a shell passes through unchanged. Cursors are opaque, and
 * world-local's contain `|`, which would turn a copied hint into a pipe.
 */
const shellQuote = (value: string): string =>
  /^[A-Za-z0-9_\-.:=/+@,%]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, `'\\''`)}'`;

const joinAlternatives = (items: string[]): string => {
  if (items.length <= 1) return items.join('');
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items.at(-1)}`;
};

/**
 * The line a listing prints when it stopped with more rows behind it.
 *
 * It names the next page's cursor, since `--interactive` needs a TTY and
 * `--json` ignores it: without the cursor, a script had no way past the
 * first page of a listing whose JSON output is a bare array.
 */
export const moreResultsMessage = (
  page: Pick<PageData<unknown>, 'cursor' | 'cursorReusable'>,
  options: { supportsAll?: boolean; json?: boolean } = {}
): string => {
  const ways: string[] = [];
  if (page.cursor && page.cursorReusable !== false) {
    ways.push(`--cursor ${shellQuote(page.cursor)} for the next page`);
  }
  if (options.supportsAll) {
    ways.push('--all for every page');
  }
  if (!options.json) {
    ways.push('--interactive (-i) to page through them');
  }
  return ways.length > 0
    ? `More results available. Pass ${joinAlternatives(ways)}.`
    : 'More results available.';
};

/**
 * Follow cursors from `initialCursor` until the backend reports no more
 * rows, and return every row as one page.
 *
 * Throws rather than return a short answer: a backend that claims more rows
 * but gives no cursor would end the read early while looking complete, and
 * one that repeats a cursor would loop forever.
 */
export async function fetchAllPages<TData>(
  fetchPage: (cursor: string | undefined) => Promise<PageData<TData>>,
  initialCursor?: string
): Promise<PageData<TData>> {
  const data: TData[] = [];
  const seen = new Set<string>();
  let cursor = initialCursor || undefined;
  if (cursor) seen.add(cursor);
  for (;;) {
    const page = await fetchPage(cursor);
    data.push(...page.data);
    if (!page.hasMore) {
      return {
        data,
        cursor: page.cursor,
        hasMore: false,
        pageInfo: page.pageInfo,
      };
    }
    if (!page.cursor) {
      throw new Error(
        'The backend reported more results but returned no cursor to fetch them with.'
      );
    }
    if (seen.has(page.cursor)) {
      throw new Error(
        `The backend returned cursor ${JSON.stringify(page.cursor)} twice; stopping rather than reading the same page again.`
      );
    }
    seen.add(page.cursor);
    cursor = page.cursor;
  }
}

export interface AnalyticsPageInfo {
  currentLookbackDays: number;
  maxLookbackDays: number;
  currentWindowStart: Date | string;
  maxWindowStart: Date | string;
  upgradeAvailable: boolean;
}

export const getPageInfoUpgradeHint = (
  pageInfo: AnalyticsPageInfo | undefined
): string | undefined => {
  if (
    !pageInfo?.upgradeAvailable ||
    pageInfo.currentLookbackDays >= pageInfo.maxLookbackDays
  ) {
    return undefined;
  }

  return `Showing the last ${pageInfo.currentLookbackDays} days of workflow observability data. Upgrade Observability Plus to query up to ${pageInfo.maxLookbackDays} days.`;
};

const showPageInfoUpgradeHint = (
  pageInfo: AnalyticsPageInfo | undefined
): void => {
  const hint = getPageInfoUpgradeHint(pageInfo);
  if (hint) {
    logger.info(hint);
  }
};

/**
 * Generic pagination handler for list operations
 */
export interface ListPaginationOptions<TData> {
  /**
   * Initial cursor from CLI options
   */
  initialCursor?: string;

  /**
   * Fetch function that returns paginated data
   */
  fetchPage: (cursor: string | undefined) => Promise<PageData<TData>>;

  /**
   * Display function that renders the current page
   */
  displayPage: (
    data: TData[],
    pageIndex: number,
    page: PageData<TData>
  ) => void | Promise<void>;

  /**
   * Optional callback for when fetching starts
   */
  onFetchStart?: (pageIndex: number) => void;

  /**
   * Enable interactive pagination with keyboard controls
   */
  interactive?: boolean;

  /**
   * Read every page from `initialCursor` on and display them as one page
   * (`--all`). Never combined with `interactive`; the command rejects that.
   */
  all?: boolean;

  /**
   * Whether this listing accepts `--all`, so the more-results hint can
   * offer it.
   */
  supportsAll?: boolean;

  /**
   * Whether to print the plan-window upgrade hint from `page.pageInfo`.
   * Defaults to `true`; callers that queried an explicit window wider than
   * `pageInfo.currentLookbackDays` (such as `runs --since 30d`) should disable
   * it so the CLI does not claim it only showed the shorter plan window.
   */
  showUpgradeHint?: boolean;
}

/**
 * Setup pagination for list operations with page caching
 */
export async function setupListPagination<TData>(
  options: ListPaginationOptions<TData>
): Promise<void> {
  const {
    initialCursor,
    fetchPage: fetchOnePage,
    displayPage,
    onFetchStart,
    interactive,
    all,
    supportsAll,
    showUpgradeHint = true,
  } = options;

  const fetchPage = all
    ? () => fetchAllPages(fetchOnePage, initialCursor)
    : fetchOnePage;

  // Interactive mode requires both TTY support and explicit --interactive flag
  const enableInteractive = !all && interactive && isInteractive();

  // Pages stack - stores all fetched pages
  const pages: PageData<TData>[] = [];

  // Current page index (0-based)
  let pageIndex = 0;

  /**
   * Fetch and display a specific page
   */
  const showPage = async (index: number, cursor?: string) => {
    if (onFetchStart) {
      onFetchStart(index);
    }

    const page = await fetchPage(cursor);
    pages[index] = page;
    pageIndex = index;

    // Clear screen for subsequent pages in interactive mode
    if (enableInteractive) {
      console.clear();
    }

    await displayPage(page.data, index, page);
    if (showUpgradeHint) {
      showPageInfoUpgradeHint(page.pageInfo);
    }
    return page;
  };

  // Fetch and display first page
  const firstPage = await showPage(0, initialCursor);

  // In non-interactive mode, show info if there are more pages
  if (!enableInteractive) {
    if (firstPage.hasMore) {
      logger.info(`\n${moreResultsMessage(firstPage, { supportsAll })}`);
    }
    return;
  }

  // Setup pagination state
  const paginationState: PaginationState = {
    cursor: firstPage.cursor,
    hasMore: firstPage.hasMore,
    hasPrevious: false,
    currentPage: 1,
    totalPages: 1,
    hasMorePagesAvailable: firstPage.hasMore,
  };

  showPaginationState(paginationState);

  const cleanup = setupPaginationListener(paginationState, {
    onNext: async () => {
      const newPageIndex = pageIndex + 1;

      // Check if we already have this page cached
      if (pages[newPageIndex]) {
        pageIndex = newPageIndex;
        const cachedPage = pages[newPageIndex];

        if (enableInteractive) {
          console.clear();
        }

        await displayPage(cachedPage.data, pageIndex, cachedPage);
        showPageInfoUpgradeHint(cachedPage.pageInfo);

        paginationState.cursor = cachedPage.cursor;
        paginationState.hasMore = cachedPage.hasMore;
        paginationState.hasPrevious = pageIndex > 0;
        paginationState.currentPage = pageIndex + 1;
        paginationState.totalPages = pages.length;
        // Check if the last page in cache has more data
        paginationState.hasMorePagesAvailable = pages[pages.length - 1].hasMore;
      } else {
        // Fetch new page using cursor from current page
        const currentPage = pages[pageIndex];
        const nextPage = await showPage(
          newPageIndex,
          currentPage.cursor || undefined
        );

        paginationState.cursor = nextPage.cursor;
        paginationState.hasMore = nextPage.hasMore;
        paginationState.hasPrevious = pageIndex > 0;
        paginationState.currentPage = pageIndex + 1;
        paginationState.totalPages = pages.length;
        // Check if the last page in cache has more data
        paginationState.hasMorePagesAvailable = pages[pages.length - 1].hasMore;
      }

      showPaginationState(paginationState);
    },
    onPrevious: async () => {
      // Special case: on first page, reload
      if (pageIndex === 0) {
        pages.length = 0; // Clear cache
        const reloadedPage = await showPage(0, initialCursor);

        paginationState.cursor = reloadedPage.cursor;
        paginationState.hasMore = reloadedPage.hasMore;
        paginationState.hasPrevious = false;
        paginationState.currentPage = 1;
        paginationState.totalPages = 1;
        paginationState.hasMorePagesAvailable = reloadedPage.hasMore;
      } else {
        // Go to previous cached page
        pageIndex--;
        const prevPage = pages[pageIndex];

        if (enableInteractive) {
          console.clear();
        }

        await displayPage(prevPage.data, pageIndex, prevPage);
        showPageInfoUpgradeHint(prevPage.pageInfo);

        paginationState.cursor = prevPage.cursor;
        paginationState.hasMore = prevPage.hasMore;
        paginationState.hasPrevious = pageIndex > 0;
        paginationState.currentPage = pageIndex + 1;
        paginationState.totalPages = pages.length;
        // Check if the last page in cache has more data
        paginationState.hasMorePagesAvailable = pages[pages.length - 1].hasMore;
      }

      showPaginationState(paginationState);
    },
    onExit: () => {
      cleanup();
      process.exit(0);
    },
  });

  // Keep process alive
  return new Promise(() => {});
}
