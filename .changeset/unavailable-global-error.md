---
'@workflow/core': patch
---

Improve the error when workflow code uses a Node.js global the workflow sandbox doesn't provide, such as `EventTarget` or `Buffer`
