import { MobileDocsBar } from '@vercel/geistdocs/mobile-docs-bar';
import { createDocsPage } from '@vercel/geistdocs/pages/docs';
import { Card, type CardProps } from 'fumadocs-ui/components/card';
import { notFound, redirect } from 'next/navigation';
import type { ComponentProps, ComponentType } from 'react';
import { AutoCards } from '@/components/geistdocs/auto-cards';
import { getMDXComponents } from '@/components/geistdocs/mdx-components';
import { config } from '@/lib/geistdocs/config';
import {
  getPinnedDocsTree,
  getPinnedVersion,
  getPinnedVersionIdFromUrl,
  loadPinnedPage,
  pinnedSourceBundle,
  rewriteHrefForPinnedVersion,
} from '@/lib/geistdocs/pinned-versions';
import { resolveSectionChildren } from '@/lib/geistdocs/section-children';
import { geistdocsSource } from '@/lib/geistdocs/source';
import { canViewPage } from '@/lib/geistdocs/visibility';

type Params = Awaited<
  PageProps<'/[lang]/[version]/docs/[[...slug]]'>['params']
>;

const DEFAULT_LANG = config.defaultLanguage ?? 'en';

const versionOf = (page: { url: string }) =>
  getPinnedVersionIdFromUrl(page.url) ?? '';

const docsPage = createDocsPage({
  canViewPage,
  // Pinned content comes from a published tarball, not this repository, so
  // there is no file to edit on GitHub.
  config: { ...config, github: undefined },
  source: pinnedSourceBundle,
  mdx: ({ link, page }) => {
    const id = versionOf(page);
    const PinnedCard = (props: CardProps) => (
      <Card {...props} href={rewriteHrefForPinnedVersion(props.href, id)} />
    );
    return getMDXComponents({
      a: link,
      Card: PinnedCard,
      AutoCards: () => (
        <AutoCards
          items={resolveSectionChildren(
            getPinnedDocsTree(DEFAULT_LANG, id),
            page.url
          )}
        />
      ),
    });
  },
  // Content links are authored against the current `/docs/...` and
  // `/cookbook/...` URL spaces; keep them inside the release being read.
  resolveLink: ({ link, page }) => {
    const id = versionOf(page);
    const Link = link as ComponentType<ComponentProps<'a'>>;
    const PinnedLink = (props: ComponentProps<'a'>) => (
      <Link {...props} href={rewriteHrefForPinnedVersion(props.href, id)} />
    );
    return PinnedLink;
  },
  tableOfContentPopover: {
    enabled: false,
  },
  renderTop: ({ data }) => <MobileDocsBar toc={data.toc} />,
  metadata: ({ metadata, page }) => {
    const version = getPinnedVersion(versionOf(page));
    const latestSlug = page.slugs.slice(2);
    const latestPage = geistdocsSource.source.getPage(latestSlug);

    // Pinned pages have no Markdown export route, so drop the advertised one.
    const { types: _markdownTypes, ...alternates } = metadata.alternates ?? {};

    return {
      ...metadata,
      title: `${page.data.title} · ${version?.label ?? versionOf(page)}`,
      alternates: {
        ...alternates,
        // Consolidate search engines on the current page when it exists.
        canonical: latestPage ? latestPage.url : page.url,
      },
      robots: {
        index: false,
        follow: true,
      },
    };
  },
});

/** Map the public route params onto the pinned source's `<id>/docs/...` slugs. */
const toSourceParams = ({ lang, slug, version }: Params) => ({
  lang,
  slug: [version, 'docs', ...(slug ?? [])],
});

const Page = async (props: PageProps<'/[lang]/[version]/docs/[[...slug]]'>) => {
  const params = await props.params;
  if (!getPinnedVersion(params.version, params.lang)) {
    notFound();
  }
  if (!params.slug?.length) {
    redirect(`/${params.lang}/${params.version}/docs/getting-started`);
  }

  const sourceParams = toSourceParams(params);
  await loadPinnedPage(sourceParams.slug, sourceParams.lang);
  return docsPage.Page({ params: Promise.resolve(sourceParams) });
};

export default Page;

// Pinned versions render on first request and are cached from then on, so
// adding a release does not multiply the number of pages prerendered at build.
export const dynamicParams = true;
export const generateStaticParams = () => [];

export const generateMetadata = async (
  props: PageProps<'/[lang]/[version]/docs/[[...slug]]'>
) => {
  const params = await props.params;
  if (!getPinnedVersion(params.version, params.lang)) {
    return {};
  }
  const sourceParams = toSourceParams(params);
  await loadPinnedPage(sourceParams.slug, sourceParams.lang);
  return docsPage.generateMetadata({ params: Promise.resolve(sourceParams) });
};
