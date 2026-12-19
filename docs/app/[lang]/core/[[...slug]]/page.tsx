import { MobileDocsBar } from '@vercel/geistdocs/mobile-docs-bar';
import { createDocsPage } from '@vercel/geistdocs/pages/docs';
import { CoreDiagram } from '@/components/custom/core-diagram';
import { getMDXComponents } from '@/components/geistdocs/mdx-components';
import { config } from '@/lib/geistdocs/config';
import { coreSource } from '@/lib/geistdocs/source';

const docsPage = createDocsPage({
  config: {
    ...config,
    github: config.github && {
      ...config.github,
      editPath: 'docs/content/core/{path}',
    },
  },
  source: coreSource,
  mdx: ({ link }) => getMDXComponents({ a: link, Mermaid: CoreDiagram }),
  tableOfContentPopover: { enabled: false },
  renderTop: ({ data }) => <MobileDocsBar toc={data.toc} />,
  metadata: ({ metadata, page }) => ({
    ...metadata,
    alternates: {
      ...metadata.alternates,
      canonical: page.url,
      types: {
        ...metadata.alternates?.types,
        'text/markdown': `${page.url}.md`,
      },
    },
  }),
});

export default docsPage.Page;
export const generateStaticParams = docsPage.generateStaticParams;
export const generateMetadata = docsPage.generateMetadata;
