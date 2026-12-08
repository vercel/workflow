---
"@workflow/builders": patch
---

Allow the workflow bundle to load when a dependency imports a Node.js built-in or subclasses a built-in such as `EventEmitter`. The build warns about each built-in it replaces and names its importer. Calling or constructing a stand-in throws a `NodeJsModuleInWorkflowError`, including during module initialization. Node.js modules imported from your own code still fail the build.
