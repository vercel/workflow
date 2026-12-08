---
'@workflow/world-vercel': patch
---

Cache run keys fetched for runs from other deployments, so repeated stream reads no longer re-fetch them.
