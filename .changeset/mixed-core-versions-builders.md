---
"@workflow/builders": patch
---

Fail the build when its bundles contain more than one version of `@workflow/core`, which makes runs fail with `CORRUPTED_EVENT_LOG` when one version replays a run written by another. Set `WORKFLOW_ALLOW_MIXED_CORE_VERSIONS=1` to downgrade the error to a warning.
