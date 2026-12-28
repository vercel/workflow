---
"@workflow/world-vercel": minor
---

Allow passing a custom `getEncryptionKeyForRun` callback (typed as `GetEncryptionKeyForRun`) in `APIConfig` (`createWorld(config)`) so callers can supply project-scoped or externally managed encryption keys without relying on deployment-pinned `VERCEL_DEPLOYMENT_KEY` / `/v1/workflow/run-key` lookups.
