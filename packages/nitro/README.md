# workflow/nitro

The docs have moved! Refer to them [here](https://workflow-sdk.dev/)

The Nitro module uses Nitro's `workspaceDir` as the workflow project root, so monorepo apps can import sibling workspace packages without extra workflow config.

With `WORKFLOW_INLINE_DELIVERY=1` at build time and runtime, Nitro v3 production
Node.js builds make the combined flow entry available to API routes for held
inline deliveries. Without the opt-in, the builder adds no inline-entry alias
and runs stay queued. Development, Nitro v2 and worker presets stay queued.
