import Link from 'next/link';
import type { PinnedDocsVersion } from '@/lib/geistdocs/pinned-versions';

interface PinnedVersionBannerProps {
  /** The same page on the latest docs, or the docs root when it has none. */
  latestHref: string;
  version: PinnedDocsVersion;
}

/**
 * Shown on release-pinned docs (`/v5.8/docs/...`, `/canary/docs/...`) so a
 * reader always knows which release the page describes, with a one-click path
 * to the latest docs.
 */
export const PinnedVersionBanner = ({
  latestHref,
  version,
}: PinnedVersionBannerProps) => (
  <div className="border-b bg-amber-100 px-4 py-2 text-center text-sm dark:bg-amber-950/40">
    <div className="mx-auto flex max-w-[1448px] flex-wrap items-center justify-center gap-x-3 gap-y-1">
      <span className="text-amber-900 dark:text-amber-200">
        {version.kind === 'canary'
          ? 'Viewing unreleased docs from main. They can describe changes that are not in a published release yet.'
          : `Viewing documentation for Workflow ${version.version}.`}
      </span>
      <Link
        className="font-medium text-amber-900 underline underline-offset-4 decoration-amber-900/40 transition-colors hover:decoration-amber-900 dark:text-amber-200 dark:decoration-amber-200/40 dark:hover:decoration-amber-200"
        href={latestHref}
      >
        Go to the latest release
      </Link>
    </div>
  </div>
);
