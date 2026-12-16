---
"@workflow/builders": patch
"@workflow/nest": patch
"@workflow/swc-plugin": patch
---

`workflow-nest build --vercel --instrumentation <path>` runs that module first in the Vercel workflow function, before any step module, so apps can set up OpenTelemetry or error reporting there. Its initialization and in-package setup imports are preserved during bundling.
