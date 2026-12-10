import Link from 'next/link';
import { docsReleaseVersion } from '@/lib/geistdocs/canary-docs';

interface CanaryBannerProps {
  /** The same page on the latest docs, or the docs root when it has none. */
  latestHref: string;
}

/**
 * Shown on `/canary/docs/...` so a reader always knows the page can describe
 * changes that have not shipped, with a one-click path to the released docs.
 */
export const CanaryBanner = ({ latestHref }: CanaryBannerProps) => (
  <div className="border-b bg-amber-100 px-4 py-2 text-center text-sm dark:bg-amber-950/40">
    <div className="mx-auto flex max-w-[1448px] flex-wrap items-center justify-center gap-x-3 gap-y-1">
      <span className="text-amber-900 dark:text-amber-200">
        Viewing unreleased docs from main. They can describe changes that are
        not in a published release yet.
      </span>
      <Link
        className="font-medium text-amber-900 underline underline-offset-4 decoration-amber-900/40 transition-colors hover:decoration-amber-900 dark:text-amber-200 dark:decoration-amber-200/40 dark:hover:decoration-amber-200"
        href={latestHref}
      >
        {docsReleaseVersion
          ? `Go to the latest release (${docsReleaseVersion})`
          : 'Go to the latest release'}
      </Link>
    </div>
  </div>
);
