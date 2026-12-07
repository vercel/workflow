---
"@workflow/world-postgres": minor
---

Add end-to-end encryption through `WORKFLOW_POSTGRES_ENCRYPTION_KEYS`, the `encryptionKeys` option, or a `getEncryptionKeyForRun` callback, and make `createWorld()` options left out fall back to their environment variables
