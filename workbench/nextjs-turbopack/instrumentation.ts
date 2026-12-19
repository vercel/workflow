import { registerOTel } from '@vercel/otel';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Workflow lifecycle hooks are host-only. The import MUST be dynamic
    // and inside the runtime guard (the canonical Next.js pattern for
    // node-only instrumentation): a static top-level import would pull
    // `workflow/api` → world-init → @workflow/world-local → fs into every
    // compile target of instrumentation.ts, and the non-node ones cannot
    // resolve `fs` (breaks the webpack workbench's build).
    const { registerE2eLifecycleHooks } = await import('./lifecycle-hooks-e2e');
    registerE2eLifecycleHooks();

    // Resolve the World from `instrumentation.ts`, as the Postgres World docs
    // tell apps to. Next.js compiles this file in its own module layer, so the
    // World (and anything a World keeps outside its instance) is first created
    // in a different module copy from the one the workflow routes load. That
    // is the shape that hid a silent WS-to-HTTP events transport fallback
    // (#3730): the deployed WS-transport lane only catches it when one app in
    // its matrix starts this way. Resolve it at boot in every lane.
    const { getWorld } = await import('workflow/runtime');
    await getWorld();
    if (process.env.WORKFLOW_EXPERIMENTAL_CORE === 'rust-wasm') {
      const { registerRustCore } = await import('./rust-core-e2e');
      await registerRustCore();
    }
  }
  registerOTel({
    serviceName: 'nextjs-turbopack',
    instrumentationConfig: {
      fetch: {
        // By default @vercel/otel only propagates W3C trace context to Vercel
        // deployment URLs, so outgoing requests to the world-vercel backend
        // (vercel-workflow.com) and the Vercel Queue Service
        // (*.vercel-queue.com) get a client span with no `traceparent` header
        // — which breaks the trace link to those services' spans in APM.
        // Explicitly propagate context to both domains so traces stay
        // correlated end to end.
        // https://vercel.com/docs/tracing/instrumentation#configuring-context-propagation
        propagateContextUrls: [/vercel-workflow\.com/, /vercel-queue\.com/],
      },
    },
  });
}
