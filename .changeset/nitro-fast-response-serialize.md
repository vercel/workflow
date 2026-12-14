---
"@workflow/core": patch
---

Serialize native `Response` objects (such as what `fetch()` returns) when the host replaces `globalThis.Response` with a subclass. Nitro 3.0.261211-rc installs srvx's `FastResponse` this way, so steps returning a fetched `Response` failed with "Failed to serialize step return value".
