---
"@workflow/world-vercel": patch
---

End every Vercel World request by its deadline even when aborting it does not end it: snapshot saves and loads, the run-key fetch, the deployment lookup, stream writes, queue client requests, response body reads and the live feed's subscription. A held request now fails with a retryable timeout instead of holding the invocation until its maximum duration.
