---
"@workflow/nitro": patch
---

Restore the `https://` scheme on webhook request URLs on Vercel when the app uses Nitro's node entry (`vercel: { entryFormat: 'node' }`, as express and fastify apps do). That entry builds srvx requests without `trustProxy`, so srvx ignores `X-Forwarded-Proto` and the `Request` a workflow received from a webhook read `http://`.
