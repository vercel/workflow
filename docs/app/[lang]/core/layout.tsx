import { GeistdocsDocsLayout } from '@vercel/geistdocs/layout';
import { config } from '@/lib/geistdocs/config';
import { coreSource } from '@/lib/geistdocs/source';

export default async function Layout({
  children,
  params,
}: LayoutProps<'/[lang]/core'>) {
  const { lang } = await params;
  return (
    <GeistdocsDocsLayout
      config={config}
      tree={coreSource.source.pageTree[lang]}
    >
      {children}
    </GeistdocsDocsLayout>
  );
}
