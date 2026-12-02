---
"@workflow/core": patch
---

Describe thrown non-error values with `util.inspect` (for example `{ status: 503 }` instead of `{"status":503}`), bounding their size and never running their own code.
