---
"@workflow/world-vercel": patch
---

Update `@vercel/oidc` to 6.0.4 so local OIDC token refresh prefers the Vercel CLI without loading `@vercel/cli-config`'s bundled `zod`. This dependency requires Node.js 22 or later.
