import type { Metadata } from 'next';
import {
  generateWorldMetadata,
  WorldDetailPage,
} from '@/components/worlds/world-detail-page';
import {
  generateWorldsGuideMetadata,
  getWorldsGuideSlugs,
  WorldsGuidePage,
} from '@/components/worlds/worlds-guide-page';
import { getWorldIds } from '@/lib/worlds-data';

interface PageProps {
  params: Promise<{ id: string }>;
}

// `/worlds/<id>` serves both a World's page (an id in worlds-manifest.json)
// and the guide pages in content/worlds/v5, such as `building-a-world`.
export async function generateStaticParams() {
  const ids = getWorldIds();
  return [...ids, ...getWorldsGuideSlugs('v5', ids)].map((id) => ({ id }));
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  if (!getWorldIds().includes(id)) {
    return generateWorldsGuideMetadata(id, 'v5');
  }
  return generateWorldMetadata(id, 'v5');
}

export default async function Page({ params }: PageProps) {
  const { id } = await params;
  if (!getWorldIds().includes(id)) {
    return <WorldsGuidePage slug={id} version="v5" />;
  }
  return <WorldDetailPage id={id} version="v5" />;
}
