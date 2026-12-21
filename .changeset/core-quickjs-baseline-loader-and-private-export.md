---
"@workflow/core": patch
---

Accept an optional `loadAsset` loader in `createPrebuiltQuickJSBaseline()` and export `@workflow/core/private` from `package.json#exports` so bundled hosts can build QuickJS baselines and resolve internal step registration helpers without workarounds.
