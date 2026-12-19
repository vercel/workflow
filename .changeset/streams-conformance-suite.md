---
"@workflow/world": patch
---

Add a streams conformance suite (`@workflow/world/test-support/streams-conformance.js`) and spell out the `Streamer` contract, including that `getInfo().tailIndex` never counts the end-of-stream marker.
