import { notFound } from 'next/navigation';
import { CanaryBanner } from '@/components/geistdocs/canary-banner';
import { DocsLayout } from '@/components/geistdocs/docs-layout';
import {
  CANARY_VERSION_ID,
  getCanaryDocsTree,
  hasCanaryDocs,
} from '@/lib/geistdocs/canary-docs';
import { geistdocsSource } from '@/lib/geistdocs/source';

// This layout lives inside `[[...slug]]` rather than next to it so that
// `params.slug` is available: the sidebar needs the active page to decide
// whether to drill into a section. See `DocsLayout`.
const Layout = async ({
  children,
  params,
}: LayoutProps<'/[lang]/canary/docs/[[...slug]]'>) => {
  const { lang, slug } = await params;
  // No canary docs when `/docs` already renders the working tree.
  if (!hasCanaryDocs(lang)) {
    notFound();
  }

  // Deep-link the banner to the same page on the latest docs when it exists
  // there; otherwise land on the docs root.
  const latestHref =
    slug?.length && geistdocsSource.source.getPage(slug, lang)
      ? `/${lang}/docs/${slug.join('/')}`
      : `/${lang}/docs`;

  return (
    <div className="bg-background-200">
      <CanaryBanner latestHref={latestHref} />
      <DocsLayout
        activeSlug={slug}
        currentVersion={CANARY_VERSION_ID}
        lang={lang}
        tree={getCanaryDocsTree(lang)}
      >
        {children}
      </DocsLayout>
    </div>
  );
};

export default Layout;
