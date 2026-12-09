import { notFound } from 'next/navigation';
import { DocsLayout } from '@/components/geistdocs/docs-layout';
import { PinnedVersionBanner } from '@/components/geistdocs/pinned-version-banner';
import {
  getPinnedDocsTree,
  getPinnedVersion,
} from '@/lib/geistdocs/pinned-versions';
import { geistdocsSource } from '@/lib/geistdocs/source';

// This layout lives inside `[[...slug]]` rather than next to it so that
// `params.slug` is available: the sidebar needs the active page to decide
// whether to drill into a section. See `DocsLayout`.
const Layout = async ({
  children,
  params,
}: LayoutProps<'/[lang]/[version]/docs/[[...slug]]'>) => {
  const { lang, slug, version: versionId } = await params;
  const version = getPinnedVersion(versionId, lang);
  if (!version) {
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
      <PinnedVersionBanner latestHref={latestHref} version={version} />
      <DocsLayout
        activeSlug={slug}
        currentVersion={version.id}
        lang={lang}
        tree={getPinnedDocsTree(lang, version.id)}
      >
        {children}
      </DocsLayout>
    </div>
  );
};

export default Layout;
