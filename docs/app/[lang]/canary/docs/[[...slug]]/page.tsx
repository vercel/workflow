import { MobileDocsBar } from '@vercel/geistdocs/mobile-docs-bar';
import { createDocsPage } from '@vercel/geistdocs/pages/docs';
import { Card, type CardProps } from 'fumadocs-ui/components/card';
import { notFound, redirect } from 'next/navigation';
import type { ComponentProps, ComponentType } from 'react';
import { AutoCards } from '@/components/geistdocs/auto-cards';
import { getMDXComponents } from '@/components/geistdocs/mdx-components';
import {
  canarySourceBundle,
  getCanaryDocsTree,
  hasCanaryDocs,
  loadCanaryPage,
  rewriteHrefForCanary,
} from '@/lib/geistdocs/canary-docs';
import { config } from '@/lib/geistdocs/config';
import { resolveSectionChildren } from '@/lib/geistdocs/section-children';
import { geistdocsSource } from '@/lib/geistdocs/source';
import { canViewPage } from '@/lib/geistdocs/visibility';

type Params = Awaited<PageProps<'/[lang]/canary/docs/[[...slug]]'>['params']>;

const DEFAULT_LANG = config.defaultLanguage ?? 'en';

const CanaryCard = (props: CardProps) => (
  <Card {...props} href={rewriteHrefForCanary(props.href)} />
);

const docsPage = createDocsPage({
  canViewPage,
  config: {
    ...config,
    // The synced copy's paths do not map onto the repository, so there is no
    // file to edit on GitHub.
    github: undefined,
    // Canary pages have no Markdown export route, which the copy and
    // open-in-chat actions fetch.
    pageActions: { copyPage: false, openInChat: false },
  },
  source: canarySourceBundle,
  mdx: ({ link, page }) =>
    getMDXComponents({
      a: link,
      Card: CanaryCard,
      AutoCards: () => (
        <AutoCards
          items={resolveSectionChildren(
            getCanaryDocsTree(DEFAULT_LANG),
            page.url
          )}
        />
      ),
    }),
  // Content links are authored against the current `/docs/...` and
  // `/cookbook/...` URL spaces; keep them inside canary.
  resolveLink: ({ link }) => {
    const Link = link as ComponentType<ComponentProps<'a'>>;
    const CanaryLink = (props: ComponentProps<'a'>) => (
      <Link {...props} href={rewriteHrefForCanary(props.href)} />
    );
    return CanaryLink;
  },
  tableOfContentPopover: {
    enabled: false,
  },
  renderTop: ({ data }) => <MobileDocsBar toc={data.toc} />,
  metadata: ({ metadata, page }) => {
    // Source slugs are `docs/...`; the latest docs use the part after it.
    const latestPage = geistdocsSource.source.getPage(page.slugs.slice(1));

    // Canary pages have no Markdown export route, so drop the advertised one.
    const { types: _markdownTypes, ...alternates } = metadata.alternates ?? {};

    return {
      ...metadata,
      title: `${page.data.title} · Canary`,
      alternates: {
        ...alternates,
        // Consolidate search engines on the released page when it exists.
        canonical: latestPage ? latestPage.url : page.url,
      },
      robots: {
        index: false,
        follow: true,
      },
    };
  },
});

/** Map the public route params onto the canary source's `docs/...` slugs. */
const toSourceParams = ({ lang, slug }: Params) => ({
  lang,
  slug: ['docs', ...(slug ?? [])],
});

const Page = async (props: PageProps<'/[lang]/canary/docs/[[...slug]]'>) => {
  const params = await props.params;
  if (!hasCanaryDocs(params.lang)) {
    notFound();
  }
  if (!params.slug?.length) {
    redirect(`/${params.lang}/canary/docs/getting-started`);
  }

  const sourceParams = toSourceParams(params);
  await loadCanaryPage(sourceParams.slug, sourceParams.lang);
  return docsPage.Page({ params: Promise.resolve(sourceParams) });
};

export default Page;

// Canary pages render on first request and are cached from then on, so they
// do not double the number of pages prerendered at build.
export const dynamicParams = true;
export const generateStaticParams = () => [];

export const generateMetadata = async (
  props: PageProps<'/[lang]/canary/docs/[[...slug]]'>
) => {
  const params = await props.params;
  if (!hasCanaryDocs(params.lang)) {
    return {};
  }
  const sourceParams = toSourceParams(params);
  await loadCanaryPage(sourceParams.slug, sourceParams.lang);
  return docsPage.generateMetadata({ params: Promise.resolve(sourceParams) });
};
