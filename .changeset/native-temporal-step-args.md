---
'@workflow/core': patch
---

Native `Temporal` values passed to a step no longer discard the retained workflow VM. The serializer reads them through the host's own `Temporal.<Type>.prototype.toString` instead of calling the value's `toString()`, so no workflow code runs. Temporal polyfills still go through their own `toString()`, as before.
