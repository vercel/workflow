---
"@workflow/builders": patch
"@workflow/nest": patch
"@workflow/nitro": patch
"@workflow/sveltekit": patch
---

Register the workflow flow function on Vercel with `triggers`, the stable name for `experimentalTriggers`. A deprecated `experimentalTriggers` already on the flow function's config is dropped, since Vercel rejects a function that sets both. The SvelteKit and NestJS integrations remove workflow queue triggers under either name. The Next.js integration keeps `experimentalTriggers`, because `@vercel/next` reads only that name from its workflow config.
