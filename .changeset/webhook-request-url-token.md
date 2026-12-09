---
"@workflow/core": patch
"@workflow/web": patch
---

Keep webhook tokens out of stored `hook_received` request URLs, and withhold `hook_received` payloads from read-only users of the self-hosted web UI.
