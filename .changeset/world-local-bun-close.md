---
'@workflow/world-local': patch
---

Fix `world.close()` on Bun: it no longer throws on Bun's `undici` shim, always closes the database, and finalizes cached statements so `bun:sqlite` releases `world.db`.
