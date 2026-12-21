# Documentation

Documentation standards cover package READMEs, public SDK docs and compiler specifications.

## Documentation standards

Package READMEs and public SDK documentation must describe their audience and current behavior accurately.

- README.md files in each package must accurately reflect the current functionality and purpose of that package
- READMEs should not contain outdated or incorrect information about package capabilities
- When modifying package functionality, ensure corresponding README updates are included
- Document every user-configurable environment variable in the docs. The docs describe spec 9 runs (the default since v5.8.0) as the default behaviour, without naming the spec version. Where a spec 8 run (created before v5.8.0, on a World without the in-band fence, or with `WORKFLOW_SPEC_VERSION=8`) behaves differently, add a `<Spec8Note>` right after the default description; its children continue the fixed lead sentence, so start them in lowercase, keep them self-contained (no pronoun pointing outside the note), and never place the note right next to another callout. [[docs/lib/remark-spec8-note.ts|`docs/lib/remark-spec8-note.ts`]] expands it into a callout. Never add per-version sections. In `configuration/runtime-tuning.mdx`, orchestrator-only settings go in the Orchestrator section and the rest in the topic sections, each with a `<Spec8Note>` if spec 8 reads it differently or not at all. How each runtime works inside lives in its design note (for spec 9, [[packages/core/src/runtime/spec9/README.md|`packages/core/src/runtime/spec9/README.md`]]); [[docs/content/worlds/|`docs/content/worlds/`]] may name spec versions where it describes what a World implements to support them.
- Write docs as a description of how things work now, not as a changelog: no "no longer", "now", "was added", or history of past behavior. That belongs in changesets and PR descriptions. Keep pages short; don't add explanation the reader doesn't need to act.
- Docs pages never reference or link to source files in this repository. Repository-wide maintainer knowledge lives in [[lat.md]]; detailed runtime design notes live as markdown next to the code they describe (see [[architecture#Architecture#Workflow execution model|Workflow execution model]]) and are referenced from source comments.
- The docs site is public: everything under [[docs/content/|`docs/content/`]] is published on workflow-sdk.dev, indexed by search engines, and served to agents through site search, `llms.txt` and the docs MCP. Write it only for people who use the SDK or build a World. Repository-wide maintainer knowledge belongs in [[lat.md]]; detailed runtime design notes stay next to the code. Design notes, RFCs, implementation references and anything else aimed at maintainers never go into a docs page. There is no `/docs/changelog` section; release notes come from changesets (rendered at `/changelog`).
- Preview-only tooling pages go in a docs tree's `internal/` folder with `internal: true` frontmatter, which makes production answer 404 for them, keeps them out of the sidebar, sitemap, search, `llms.txt` and chat, and marks them `noindex`. Public pages never link to them.
- `pnpm --filter docs lint:links` (the Docs Links CI job) enforces the three rules above. When a page leaves the site, add a redirect in [[docs/next.config.ts|`docs/next.config.ts`]].
- When modifying skill files in [[skills/|`skills/`]], always bump the `version` field in the frontmatter metadata
- [[skills/|`skills/`]] holds skills published for SDK users. Skills for contributors working in this repository live in [[.agents/skills/|`.agents/skills/`]] and are not published. Read [[.agents/skills/web-guidelines/SKILL.md|`web-guidelines`]] before changing [[packages/web|`packages/web`]] or [[packages/web-shared|`packages/web-shared`]].

## Workflow Core guides

The independent [[docs/content/core|Workflow Core collection]] at `/core` starts with the language SDKs and explains the Rust decision engine behind them. Its examples use application directories and package interfaces, outside the npm-pinned TypeScript docs.

[[docs/content/core/index.mdx]] and [[docs/content/core/meta.json]] link to [[docs/content/core/typescript.mdx|TypeScript and JavaScript]], [[docs/content/core/python.mdx|Python]], [[docs/content/core/rust.mdx|Rust]], and [[docs/content/core/go.mdx|Go]]. Each guide uses the same checkout, links to the other implementations at `#write-the-workflow`, and explains the language's execution boundary. Installation examples distinguish published packages from registry previews.

[[docs/content/core/architecture.mdx]] follows the checkout from [[docs/content/core/python.mdx]] through a restart. [[docs/content/core/typescript.mdx]] maps those roles to the TypeScript delivery loop and distinguishes the SDK event log from the experimental turn protocol. [[docs/components/custom/core-diagram.tsx#CoreDiagram]] renders Mermaid diagrams with a zoom control for narrow screens. The Markdown view preserves the diagram source.

[[docs/content/core/payloads.mdx]] separates binding messages, comparable payloads, and storage frames. [[docs/content/core/custom-types.mdx]] uses the [[crates/bench/extensions.mjs|cross-language invoice]] to distinguish portable extensions from language-specific types. [[crates/python/tests/test_guides.py#GuideTests#test_custom_types]] checks opaque forwarding through both codecs and an unknown schema version.

[[docs/lib/geistdocs/source.ts#coreSource]] supplies the sidebar, Markdown routes, search, sitemaps and `llms.txt`. [[docs/scripts/lint.ts#checkLinks]] checks Core links against the public URL space. [[crates/python/tests/test_guides.py#GuideTests]] runs the Python examples in temporary directories using the installed wheel. The [[docs/content/core/conformance.mdx|conformance example]] supplies its own trace.

[[crates/python/check_replay.py#check_guide]] runs the read-only example on a recorded SDK history. [[crates/python/check_handoff.py#check_guide]] runs the writable example on a disposable copy of a suspended run. Both pass a directory and run ID directly. The [[docs/content/core/postgres.mdx|Postgres walkthrough]] reuses the Local World workflow definitions with a run ID and connection settings from the application.

[[crates/python/check_postgres_worker.py#check_guide]] executes the [[docs/content/core/postgres-worker.mdx|native Postgres worker examples]] with the installed wheel against a migrated test database. They cover a split join, a delay joined with two steps, two external approvals sent from Python, caught and uncaught rejections, a queued retry and a second delivery at the recorded sleep deadline.

[[crates/python/check_vercel.py#check_guide]] runs the read examples from the [[docs/content/core/vercel.mdx|Vercel World guide]]. [[crates/python/check_vercel_write.py#check_guide]] starts the increment workflow through a loopback API and verifies the shipping worker's result. [[crates/python/check_vercel_worker.py#check_guide]] runs the polling and hook sender examples in separate Python processes and checks the target namespace.

## Release-pinned docs

Production docs describe what is published on npm, not what is on `main`, the way nextjs.org builds its docs. There is one copy of the docs per major (`/docs`, `/v4/docs`) plus `/canary/docs`; minors and patches get no copy of their own.

Before `next build`, [[docs/scripts/sync-release-docs.mjs|`docs/scripts/sync-release-docs.mjs`]] picks a channel from `WORKFLOW_DOCS_CHANNEL`:

- `release` (the default when `VERCEL_ENV=production`): it fetches the `latest` `workflow` tarball from npm, whose `docs/` is `docs/content/docs/v<major>` at release time (copied by `prepack`), and replaces `docs/content/docs/v<major>` and `docs/content/worlds/v<major>` with it, so `/docs` and `/worlds` never race ahead of a release. The release's version is written to [[docs/lib/geistdocs/docs-release.json|`docs/lib/geistdocs/docs-release.json`]] for the version switcher. The build fails if npm cannot be reached.
- `main` (the default everywhere else): `/docs` renders the working tree, so a PR preview shows the change under review. Nothing is fetched. To see the release channel on a preview or locally, set `WORKFLOW_DOCS_CHANNEL=release` (locally also pass `--allow-overwrite`, since it rewrites tracked files).

On every Vercel deployment, previews included, the script also copies the working tree's docs to `docs/content/canary/docs`, served at `/canary/docs`. A pull request's preview therefore always shows the canary docs the way production will serve them after the merge, and the Docs Preview Smoke Checks job requests a canary page on each preview. A local build has no `/canary/docs` unless the script runs with `--canary`.

The production deployment of a release commit starts while the Release workflow is still publishing it. The working tree's `workflow` version is then newer than npm's `latest`, so the release channel polls npm until that version is published, for up to 20 minutes, and otherwise pins `/docs` to the release that is on npm. No other build waits. The Docs Preview Smoke Checks job waits for that deployment on `main`, so its timeout there covers the wait.

Vercel builds the docs with `turbo run build`, and Turborepo's strict env mode hides undeclared variables from a task. [[docs/turbo.json|`docs/turbo.json`]] therefore declares `VERCEL`, `VERCEL_ENV`, `WORKFLOW_DOCS_CHANNEL` and `WORKFLOW_DOCS_SKIP_VERSION_SYNC` for the docs build, and turns its Turborepo cache off: what the release channel builds depends on what npm has published, which no cache key covers, so a cache hit could replay a build of another channel or an older release.

A docs fix for released behavior reaches `/docs` with the next release. Until then it is visible at `/canary/docs`; to publish it sooner, redeploy production with `WORKFLOW_DOCS_CHANNEL=main`.

`docs/content/canary/` is generated and gitignored. Its pages render through [[docs/lib/geistdocs/canary-docs.ts|`docs/lib/geistdocs/canary-docs.ts`]] on first request (none are prerendered), are `noindex` with the canonical pointing at the released page, and stay out of search, `llms.txt` and the sitemap. The collection uses fumadocs-mdx `async` mode, so the canary tree is still compiled at build time: every Vercel build compiles one more docs tree than a local one.

The docs of an earlier minor are not on the site. They ship in that release's npm package (`node_modules/workflow/docs`), which is what agents read, and `/changelog` lists what each release changed.

## SWC plugin

When modifying the SWC compiler plugin ([[packages/swc-plugin-workflow|`packages/swc-plugin-workflow`]]), you must also update the specification document at [[packages/swc-plugin-workflow/spec.md|`packages/swc-plugin-workflow/spec.md`]] to reflect any changes to the transformation behavior.
