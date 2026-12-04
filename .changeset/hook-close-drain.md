---
"@workflow/core": patch
---

Add `hook.close()`, which stops a Hook from accepting new payloads like `dispose()` but still delivers the ones received before its disposal.
