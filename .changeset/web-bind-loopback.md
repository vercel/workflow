---
'@workflow/web': patch
---

Listen on `127.0.0.1` only while `WORKFLOW_WEB_AUTH` is unset, since only loopback clients are served then. `HOST` overrides the address.
