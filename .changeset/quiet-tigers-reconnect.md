---
'@workflow/ai': patch
---

Fix `WorkflowChatTransport` building a malformed reconnect URL when `prepareReconnectToStreamRequest` returns an `api` that already has a query string.
