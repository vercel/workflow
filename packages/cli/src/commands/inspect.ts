import { Args, Flags } from '@oclif/core';
import { VERCEL_403_ERROR_MESSAGE } from '@workflow/errors';
import { WorkflowRunStatusSchema } from '@workflow/world';
import { BaseCommand } from '../base.js';
import { LOGGING_CONFIG, logger } from '../lib/config/log.js';
import type { InspectCLIOptions } from '../lib/config/types.js';
import {
  getObservabilityUpgradeRequiredMessage,
  isObservabilityUpgradeRequiredError,
} from '../lib/inspect/errors.js';
import { validateInspectFlags } from '../lib/inspect/flag-bounds.js';
import { cliFlags, urlFlag } from '../lib/inspect/flags.js';
import { resolveStateFrom } from '../lib/inspect/hydration.js';
import {
  listAttributes,
  listEvents,
  listHooks,
  listRuns,
  listSleeps,
  listSteps,
  listStreamsByRunId,
  showEvent,
  showHook,
  showRun,
  showRunUsage,
  showStep,
  showStream,
} from '../lib/inspect/output.js';
import { setupCliWorld } from '../lib/inspect/setup.js';
import { launchWebUI, printDeepLink } from '../lib/inspect/web.js';

export default class Inspect extends BaseCommand {
  static description = 'Inspect runs, steps, streams, or events';

  static aliases = ['i'];

  static examples = [
    '$ workflow inspect runs',
    '$ workflow inspect attributes',
    '$ workflow inspect runs --attribute tenant=acme --status failed',
    '$ workflow inspect events --step=step_01K5WAJZ8W367CV2RFKDSDNWB8',
    '$ workflow inspect events --runId=wrun_01K5WAJZ8W367CV2RFKDSDNWB8 --json --all',
    '$ workflow inspect event evnt_00000000000000000000000003 --runId=wrun_01K5WAJZ8W367CV2RFKDSDNWB8',
    '$ workflow inspect hooks',
    '$ workflow inspect hooks --runId=wrun_01K5WAJZ8W367CV2RFKDSDNWB8',
    '$ workflow inspect hook hook_01K5WAJZ8W367CV2RFKDSDNWB8',
    '$ workflow inspect sleeps --runId=run_01K5WAJZ8W367CV2RFKDSDNWB8',
    '$ workflow inspect run wrun_01K5WAJZ8W367CV2RFKDSDNWB8 --usage',
  ];

  async catch(error: any) {
    // Check if this is a 403 error from the Vercel backend
    if (isObservabilityUpgradeRequiredError(error)) {
      logger.error(getObservabilityUpgradeRequiredMessage());
    } else if (error?.status === 403) {
      const message = VERCEL_403_ERROR_MESSAGE;
      logger.error(message);
    } else if (LOGGING_CONFIG.VERBOSE_MODE) {
      logger.error(error);
    } else {
      const errorMessage = error?.message || String(error) || 'Unknown error';
      logger.error(`Error: ${errorMessage}`);
    }
    process.exit(1);
  }

  static args = {
    resource: Args.string({
      description:
        'what to inspect: run(s) | step(s) | stream(s) | event(s) | hook(s) | sleep(s) | attribute(s)',
      required: true,
      options: [
        'r',
        'run',
        'runs',
        's',
        'step',
        'steps',
        'e',
        'event',
        'events',
        'st',
        'stream',
        'streams',
        'h',
        'hook',
        'hooks',
        'w',
        'web',
        'sleep',
        'sleeps',
        'a',
        'attr',
        'attribute',
        'attributes',
      ],
    }),
    id: Args.string({
      description: 'ID of the resource if inspecting a specific item',
      required: false,
    }),
  } as const;

  static flags = {
    runId: Flags.string({
      description:
        'Run ID to filter by (required for steps, sleeps, and events, and for hooks on the vercel backend. Optional for hooks elsewhere.)',
      required: false,
      char: 'r',
      aliases: ['run'],
      helpGroup: 'Filtering',
      helpLabel: '-r, --runId',
      helpValue: 'RUN_ID',
    }),
    stepId: Flags.string({
      description: 'step ID to filter by (only for events)',
      required: false,
      char: 's',
      aliases: ['step'],
      helpGroup: 'Filtering',
      helpLabel: '-s, --stepId',
      helpValue: 'STEP_ID',
    }),
    hookId: Flags.string({
      description: 'hook ID to filter by (only for events)',
      required: false,
      aliases: ['hook'],
      helpGroup: 'Filtering',
      helpLabel: '--hookId',
      helpValue: 'HOOK_ID',
    }),
    attribute: Flags.string({
      description:
        'filter runs by attribute, as key=value; repeatable up to 8 times',
      required: false,
      multiple: true,
      helpGroup: 'Filtering',
      helpLabel: '--attribute',
      helpValue: 'KEY=VALUE',
    }),
    workflowName: Flags.string({
      description:
        'workflow name to filter by, in full or the short name the runs table shows (runs and attributes)',
      required: false,
      char: 'n',
      aliases: ['workflow'],
      helpGroup: 'Filtering',
      helpLabel: '-n, --workflowName',
    }),
    status: Flags.string({
      description: 'filter runs by status (only for runs)',
      required: false,
      options: [...WorkflowRunStatusSchema.options],
      helpGroup: 'Filtering',
      helpLabel: '--status',
    }),
    since: Flags.string({
      description:
        'list items active since a relative duration (30m, 12h, 7d, 2w) or timestamp; defaults to the backend window (runs and attributes)',
      required: false,
      helpGroup: 'Filtering',
      helpLabel: '--since',
      helpValue: 'DURATION|TIMESTAMP',
    }),
    until: Flags.string({
      description:
        'end of the --since listing window, as a relative duration or timestamp; defaults to now (runs and attributes)',
      required: false,
      helpGroup: 'Filtering',
      helpLabel: '--until',
      helpValue: 'DURATION|TIMESTAMP',
    }),
    withData: Flags.boolean({
      description:
        'include full input/output data in list views (deprecated for list views — use `inspect <resource> <id>` to view payloads)',
      required: false,
      char: 'd',
      default: false,
      helpGroup: 'Display',
      helpLabel: '-d, --withData',
    }),
    decrypt: Flags.boolean({
      description:
        'decrypt encrypted values (triggers audit-logged key retrieval)',
      required: false,
      default: false,
      helpGroup: 'Display',
      helpLabel: '--decrypt',
    }),
    usage: Flags.boolean({
      description:
        "show a run's usage: its events by type, and its storage (only for `inspect run <id>`; local backend, or vercel with WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1)",
      required: false,
      default: false,
      helpGroup: 'Display',
      helpLabel: '--usage',
    }),
    all: Flags.boolean({
      description:
        'follow cursors to the last page and print every row (steps, events, and sleeps); --limit sets the page size',
      required: false,
      default: false,
      helpGroup: 'Filtering',
      helpLabel: '--all',
    }),
    ...cliFlags,
    ...urlFlag,
  } as const;

  public async run(): Promise<void> {
    try {
      const { args, flags } = await this.parse(Inspect);

      const resource = normalizeResource(args.resource);
      if (!resource) {
        this.logError(
          `Unknown resource "${args.resource}": must be one of: run(s), step(s), stream(s), event(s), hook(s), sleep(s), attribute(s)`
        );
        process.exitCode = 1;
        return;
      }

      const id = args.id;

      // Bounds and `--attribute` parsing, both before any backend setup: a
      // mistyped flag should name itself rather than surface as a rejected
      // argument from the read path, and a malformed pair used to cost a
      // full auth and project lookup before failing.
      const bounded = validateInspectFlags({
        resource,
        hasId: id !== undefined,
        limit: flags.limit,
        runId: flags.runId,
        attribute: flags.attribute,
        opensWebUi:
          Boolean(flags.url) || Boolean(flags.web) || resource === 'web',
        withData: flags.withData,
        all: flags.all,
        interactive: flags.interactive,
        usage: flags.usage,
        decrypt: flags.decrypt,
      });
      if ('error' in bounded) {
        this.logError(bounded.error);
        process.exitCode = 1;
        return;
      }
      const { attributes } = bounded;

      // Print-only deep link: resolve config and emit the URL, no browser/server.
      if (flags.url) {
        const actualResource = resource === 'web' ? 'run' : resource;
        await printDeepLink(actualResource, id, flags, this.config.version);
        return;
      }

      // For web mode, allow config errors so we can open the web UI for configuration
      const isWebMode = flags.web || resource === 'web';
      const world = await setupCliWorld(flags, this.config.version, isWebMode);

      // Handle web UI mode
      if (isWebMode) {
        const actualResource = resource === 'web' ? 'run' : resource;
        await launchWebUI(actualResource, id, flags, this.config.version);
        return;
      }

      // For non-web commands, we need a valid world
      if (!world) {
        throw new Error(
          'Failed to connect to backend. Check your configuration.'
        );
      }

      // Values a run stored by reference rebuild from its history.
      resolveStateFrom(world);

      // Convert flags to InspectCLIOptions with proper typing
      const options = toInspectOptions(flags, attributes);

      if (resource === 'run') {
        if (id && options.usage) {
          await showRunUsage(world, id, options);
        } else if (id) {
          await showRun(world, id, options);
        } else {
          await listRuns(world, options);
        }
        return;
      }

      if (resource === 'step') {
        if (id) {
          await showStep(world, id, options);
        } else {
          await listSteps(world, options);
        }
        return;
      }

      if (resource === 'stream') {
        if (id) {
          await showStream(world, id, options);
        } else {
          await listStreamsByRunId(world, options);
        }
        return;
      }

      if (resource === 'event') {
        if (id) {
          await showEvent(world, id, options);
        } else {
          await listEvents(world, options);
        }
        return;
      }

      if (resource === 'hook') {
        if (id) {
          await showHook(world, id, options);
        } else {
          await listHooks(world, options);
        }
        return;
      }

      if (resource === 'sleep') {
        if (id) {
          this.logError(
            'Sleep-ID is not supported for sleeps. Filter by run-id instead. Usage: `workflow inspect sleeps --runId=<id>`'
          );
          process.exitCode = 1;
          return;
        }
        if (!flags.runId) {
          this.logError(
            'run-id is required for listing sleeps. Usage: `workflow inspect sleeps --runId=<id>`'
          );
          process.exitCode = 1;
          return;
        }
        await listSleeps(world, options);
        return;
      }

      if (resource === 'attribute') {
        if (id) {
          // No per-key listing exists: the analytics namespace exposes the
          // distinct keys, not the values recorded under one.
          this.logError(
            'inspect attribute does not take an ID. Usage: `workflow inspect attributes`'
          );
          process.exitCode = 1;
          return;
        }
        await listAttributes(world, options);
        return;
      }

      this.logError(
        `Unknown resource: ${resource}. Usage: ${Inspect.examples.join('\n')}`
      );
      process.exitCode = 1;
      return;
    } catch (error) {
      // Let the catch handler deal with it, but ensure we exit
      throw error;
    }
  }
}

/**
 * Project parsed flags onto the options the listings read.
 *
 * Every filtering flag must be copied through: a flag missing here parses,
 * clears validation, and is then dropped silently, which reads as a
 * successful unfiltered answer. `inspect-flag-forwarding.test.ts` pins the
 * mapping, and checks it through `Inspect.run` as well as directly: a listing's
 * own unit tests pass options in, so they cannot see a drop that happens here.
 */
export function toInspectOptions(
  flags: any,
  attributes: Record<string, string> | undefined
): InspectCLIOptions {
  return {
    json: flags.json,
    runId: flags.runId,
    stepId: flags.stepId,
    // Omitted here until now, so `--hookId` parsed, passed every check, and
    // was dropped before any listing saw it: `inspect events --hookId` sent
    // no correlationId and returned the run's whole event list.
    hookId: flags.hookId,
    cursor: flags.cursor,
    sort: flags.sort as 'asc' | 'desc' | undefined,
    limit: flags.limit,
    workflowName: flags.workflowName,
    attributes,
    status: flags.status
      ? WorkflowRunStatusSchema.parse(flags.status)
      : undefined,
    since: flags.since,
    until: flags.until,
    withData: flags.withData,
    decrypt: flags.decrypt,
    backend: flags.backend,
    interactive: flags.interactive,
    all: flags.all,
    // Only set when passed, so the options every other command builds are
    // unchanged.
    ...(flags.usage ? { usage: true } : {}),
  };
}

function normalizeResource(
  value?: string
):
  | 'run'
  | 'step'
  | 'stream'
  | 'event'
  | 'hook'
  | 'web'
  | 'sleep'
  | 'attribute'
  | undefined {
  if (!value) return undefined;
  const v = value.toLowerCase();
  if (v.startsWith('a')) return 'attribute';
  if (v.startsWith('r')) return 'run';
  if (v.startsWith('e')) return 'event';
  // `st` is the stream alias `args.resource.options` lists; it fell through
  // to the `s` (step) arm below.
  if (v === 'st' || v.startsWith('str')) return 'stream';
  if (v.startsWith('sl')) return 'sleep';
  if (v.startsWith('s')) return 'step';
  if (v.startsWith('h')) return 'hook';
  if (v.startsWith('w')) return 'web';
  return undefined;
}
