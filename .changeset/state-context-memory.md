---
"@workflow/core": patch
---

Reduce replay memory for frozen state: superseded replays' state contexts can be collected, and whole state copies read from the log share unchanged objects with the previous version.
