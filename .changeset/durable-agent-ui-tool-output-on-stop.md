---
'@workflow/ai': patch
---

Fix `DurableAgent.stream({ collectUIMessages: true })` leaving a tool part at `input-available` in `uiMessages` when `stopWhen` or `maxSteps` ends the loop on a tool-call step. The tool's output is now included.
