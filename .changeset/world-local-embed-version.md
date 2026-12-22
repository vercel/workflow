---
"@workflow/world-local": patch
---

Embed the package version at build time instead of falling back to `'bundled'`, preventing `initDataDir()` from throwing `Invalid version string: "bundled"` in bundled hosts without an adjacent `package.json`.
