# Testing

Core package tests and end-to-end suites validate workflows through workbench applications.

## Core package testing

Core package and end-to-end test commands cover local and deployed workbench applications.

```bash
# Test core functionality
cd packages/core && pnpm test

# Test specific file
cd packages/core && pnpm vitest run src/[filename].test.ts

# Run E2E tests (requires environment variables and running dev server)
# Note: Use nextjs-turbopack for local e2e testing (not example app - it has no dev server)

# Step 1: Start the dev server in background
# NOTE: WORKFLOW_PUBLIC_MANIFEST=1 is required for e2e tests to access the workflow manifest
# NOTE: WORKFLOW_QUEUE_AUTH=off matches the e2e-local CI lanes, which keep
# queue auth off until the team decides to run them with it on. It is refused
# while dynamic workflows are enabled; the dynamic-workflow e2e runs with auth
# on and starts its runs through the app (see the header of
# packages/core/e2e/e2e-dynamic-workflow.test.ts).
cd workbench/nextjs-turbopack && WORKFLOW_PUBLIC_MANIFEST=1 WORKFLOW_QUEUE_AUTH=off pnpm dev > /tmp/nextjs-dev.log 2>&1 &

# Step 2: Wait for server to be ready (usually 15-20 seconds)
sleep 15

# Step 3: Run the e2e tests from the project root
DEPLOYMENT_URL="http://localhost:3000" APP_NAME="nextjs-turbopack" pnpm vitest run packages/core/e2e/e2e.test.ts

# Step 4: Stop the dev server when done
pkill -f "pnpm dev"

# To run specific tests, use the -t flag:
DEPLOYMENT_URL="http://localhost:3000" APP_NAME="nextjs-turbopack" pnpm vitest run packages/core/e2e/e2e.test.ts -t "sleeping"

# For running E2E locally against a deployed Vercel preview/production app:
# The test matrix in .github/workflows/tests.yml is the source of truth —
# each app entry defines the project-id / project-slug needed below.
#
# Required environment variables (matches the CI `e2e-vercel-prod` job):
# - DEPLOYMENT_URL: Full URL of the deployed app (e.g. a preview deployment URL)
# - VERCEL_DEPLOYMENT_ID: The dpl_... ID of the deployment (get via `vercel inspect <url>`)
# - APP_NAME: App name (example, nextjs-turbopack, nextjs-webpack, nitro, vite,
#             nuxt, sveltekit, hono, express, fastify, astro)
# - WORKFLOW_VERCEL_ENV: "preview" or "production"
# - WORKFLOW_VERCEL_AUTH_TOKEN: Vercel auth token with access to the team
# - WORKFLOW_VERCEL_TEAM: Vercel team ID (CI uses team_nO2mCG4W8IxPIeKoSsqwAxxB for labs)
# - WORKFLOW_VERCEL_PROJECT: Vercel project ID (prj_...) — see test matrix
# - WORKFLOW_VERCEL_PROJECT_SLUG: Vercel project slug — see test matrix
# - VERCEL_OIDC_TOKEN:         Short-lived OIDC token used to bypass
#                              deployment protection via Trusted Sources.
#                              In CI this is auto-minted from the GitHub
#                              Actions runner. Locally, run
#                              `vercel env pull` from any workbench app's
#                              directory and the resulting `.env.local`
#                              will contain a `VERCEL_OIDC_TOKEN` value
#                              that all workbench projects accept (they
#                              are configured to trust each other under
#                              `trustedSources.projects`).
#
# Example (nextjs-turbopack preview deployment):
NODE_OPTIONS="--enable-source-maps" \
DEPLOYMENT_URL="https://example-nextjs-workflow-turbopack-<hash>.labs.vercel.dev" \
VERCEL_DEPLOYMENT_ID="dpl_..." \
APP_NAME="nextjs-turbopack" \
WORKFLOW_VERCEL_ENV="preview" \
WORKFLOW_VERCEL_AUTH_TOKEN="<vercel_labs_token>" \
WORKFLOW_VERCEL_TEAM="team_nO2mCG4W8IxPIeKoSsqwAxxB" \
WORKFLOW_VERCEL_PROJECT="prj_yjkM7UdHliv8bfxZ1sMJQf1pMpdi" \
WORKFLOW_VERCEL_PROJECT_SLUG="example-nextjs-workflow-turbopack" \
VERCEL_OIDC_TOKEN="$(grep VERCEL_OIDC_TOKEN workbench/nextjs-turbopack/.env.local | cut -d= -f2-)" \
pnpm run test:e2e
```

## Inline delivery validation

Inline delivery tests cover build isolation, held queue execution and resumable handoff to the flow route. The detailed contract and coverage live in the [[packages/core/src/runtime/inline-delivery.md|runtime design note]].

Request-scope validation checks that [[packages/core/src/runtime/inline-orchestrator.ts#decideInline|the final inline decision]] claims at most one eligible attempt per originating request across starts and resumes. Concurrent calls compete for that claim; ineligible calls leave it available, while a refused or throwing hold and a finished delivery do not refund it. Distinct host request contexts have separate attempts. Missing contexts and getters returning fresh wrappers queue, as do calls from steps and orchestrator deliveries, including lifecycle callbacks.

The [[packages/core/src/runtime/inline-orchestrator.test.ts|inline eligibility tests]] cover request identity, claim lifetime and nested step/lifecycle queueing guards.

The [[packages/core/e2e/route-bundle-isolation.test.ts|route isolation suite]] builds with the opt-in disabled and enabled. The [[packages/core/e2e/e2e-inline-start.test.ts|Vercel hold suite]] requires actual held deliveries in CI and exercises parallel and sequential top-level callers through real HTTP requests, using host request IDs to verify the request boundary. The [[packages/core/e2e/inline-status-route.test.ts|status-route checks]] run after package builds because they import the workbench's public Workflow entry points.

The [[packages/core/src/runtime/start-hook-inline.test.ts|held atomic start tests]] use real Local World admission and the normal orchestrator handler to cover admission races, untouched stream inputs before caller confirmation, refused candidates, and keyed send recovery across both runtime specs. The [[packages/core/src/runtime/start-hook.test.ts|start Hook API tests]] cover synchronous run-ID factory validation and metadata.

The hosted inline-start benchmark compares queued and held starts, with and without atomic Hooks, and requires matching host request IDs for inline execution when measuring time to first step.

The start and hook-resume fixture routes are pinned to the same region in [[workbench/nextjs-turbopack/vercel.json|the workbench configuration]]. This makes the strict resume test exercise inline delivery; the eligibility tests cover the queued fallback for another region.
