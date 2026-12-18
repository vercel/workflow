import { createProxy } from '@vercel/geistdocs/proxy';
import { config as geistdocsConfig } from '@/lib/geistdocs/config';
import { trackMdRequest } from '@/lib/md-tracking';

const proxy = createProxy({
  config: geistdocsConfig,
  trackMarkdownRequest: trackMdRequest,
  additionalMarkdownRoutes: [
    {
      from: '/changelog/page/*path',
      to: '/[lang]/changelog-pages.mdx/*path',
    },
    { from: '/changelog', to: '/[lang]/changelog.md' },
  ],
  markdownRoutes: [
    { from: '/docs/*path', to: '/[lang]/llms.mdx/docs/*path' },
    { from: '/core/*path', to: '/[lang]/llms.mdx/core/*path' },
    { from: '/cookbook/*path', to: '/[lang]/llms.mdx/cookbook/*path' },
    { from: '/v4/docs/*path', to: '/[lang]/llms.mdx/v4/docs/*path' },
    {
      from: '/v4/cookbook/*path',
      to: '/[lang]/llms.mdx/v4/cookbook/*path',
    },
    { from: '/worlds/*path', to: '/[lang]/llms.mdx/worlds/*path' },
    {
      from: '/v4/worlds/*path',
      to: '/[lang]/llms.mdx/v4/worlds/*path',
    },
  ],
});

export const config = {
  // Static files in public/ skip the proxy; otherwise its locale rewrite (`/en/...`) turns
  // them into 404s.
  matcher: [
    '/((?!api(?:/|$)|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|og(?:/|$)|.*\\.(?:svg|zip|png|jpe?g|gif|webp|avif|mp4|webm)$).*)',
  ],
};

export default proxy;
