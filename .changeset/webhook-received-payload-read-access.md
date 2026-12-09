---
"@workflow/web": patch
---

Withhold `hook_received` payloads from read-only users of the self-hosted web UI, since the request URL stored for a webhook delivery carries the webhook token.
