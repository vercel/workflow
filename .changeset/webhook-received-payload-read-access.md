---
"@workflow/web": patch
---

Withhold `hook_received` payloads from read-only users of the self-hosted web UI, since a webhook delivery's stored request URL carries the webhook token.
