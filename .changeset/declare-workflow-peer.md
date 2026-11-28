---
'@workflow/builders': patch
'@workflow/next': patch
---

Declare `workflow` as a peer dependency, since the generated routes import `workflow/runtime`, `workflow/api` and `workflow/internal/builtins` from the app.
