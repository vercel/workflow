---
'@workflow/world-local': patch
---

Fix `world.close()` on Bun: it no longer throws on Bun's `undici` shim and closes the database correctly
