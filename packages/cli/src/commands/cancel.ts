import readline from 'node:readline';
import { Args, Flags } from '@oclif/core';
import { cancelRun } from '@workflow/core/runtime';
import { WorkflowRunStatusSchema } from '@workflow/world';
import chalk from 'chalk';
import { BaseCommand } from '../base.js';
import {
  BULK_CANCEL_MAX_LIMIT,
  BULK_CANCEL_MIN_LIMIT,
  CANCELLABLE_STATUSES,
  CLI_CANCEL_REASON,
  performBulkCancel,
  validateBulkCancelLimit,
} from '../lib/bulk-cancel.js';
import { logger } from '../lib/config/log.js';
import { parseAttributeFilters } from '../lib/inspect/attribute-filter.js';
import { reportCommandError } from '../lib/inspect/errors.js';
import { targetFlags } from '../lib/inspect/flags.js';
import { setupCliWorld } from '../lib/inspect/setup.js';

export default class Cancel extends BaseCommand {
  static description =
    'Cancel a workflow run, or bulk-cancel runs by status/name/attribute';

  static aliases = ['c'];

  static examples = [
    '$ workflow cancel <run-id>',
    '$ workflow cancel --status=running',
    '$ workflow cancel --status=running --workflowName=myWorkflow',
    '$ workflow cancel --attribute campaignRunId=cmp_123',
    '$ workflow cancel --status=running -y',
  ];

  /**
   * Recorded in `run()` so `catch()` can tell a Vercel 403 from any other
   * one. oclif hands `catch` the error alone, with no parsed flags.
   *
   * Assigned after `this.parse()`, so a `catch` reached by a parse failure
   * sees `undefined`. That costs nothing: a parse failure is not an API
   * error, so there is no 403 to classify.
   */
  private backend?: string;

  async catch(error: any) {
    reportCommandError(error, this.backend);
  }

  static args = {
    runId: Args.string({
      description: 'ID of the run to cancel (omit for bulk mode with filters)',
      required: false,
    }),
  } as const;

  static flags = {
    ...targetFlags,
    status: Flags.string({
      // Only cancellable statuses are offered: cancelling a terminal run
      // (completed / failed / cancelled) is a no-op, so pinning one would list
      // the same page on every rerun and never advance.
      description: 'Filter runs by status for bulk cancel (pending or running)',
      required: false,
      options: [...CANCELLABLE_STATUSES],
      helpGroup: 'Bulk Cancel',
      helpLabel: '--status',
    }),
    workflowName: Flags.string({
      description: 'Filter runs by workflow name for bulk cancel',
      required: false,
      char: 'n',
      helpGroup: 'Bulk Cancel',
      helpLabel: '-n, --workflowName',
    }),
    attribute: Flags.string({
      description:
        'Filter runs by attribute for bulk cancel, as key=value; repeatable up to 8 times',
      required: false,
      multiple: true,
      helpGroup: 'Bulk Cancel',
      helpLabel: '--attribute',
      helpValue: 'KEY=VALUE',
    }),
    limit: Flags.integer({
      description: `Max runs to cancel in bulk mode (${BULK_CANCEL_MIN_LIMIT}-${BULK_CANCEL_MAX_LIMIT})`,
      required: false,
      default: 50,
      helpGroup: 'Bulk Cancel',
      helpLabel: '--limit',
      helpValue: 'NUMBER',
    }),
    confirm: Flags.boolean({
      description: 'Skip interactive confirmation prompt',
      required: false,
      char: 'y',
      default: false,
      helpGroup: 'Bulk Cancel',
      helpLabel: '-y, --confirm',
    }),
  };

  public async run(): Promise<void> {
    const { flags, args } = await this.parse(Cancel);
    this.backend = flags.backend;

    // Validate flags before any backend setup, so invalid arguments fail fast
    // instead of costing an auth and project lookup first. Scope is checked
    // before syntax so `cancel <run-id> --attribute bad` reports the conflict,
    // matching `inspect`.
    if (args.runId && flags.attribute?.length) {
      logger.error(
        '--attribute filters a bulk cancel; `workflow cancel <run-id>` already names one run. Drop the flag or the ID.'
      );
      process.exit(1);
      return;
    }

    let attributes: Record<string, string> | undefined;
    try {
      attributes = parseAttributeFilters(flags.attribute);
    } catch (error) {
      logger.error((error as Error).message);
      process.exit(1);
      return;
    }

    const limit = flags.limit ?? 50;
    if (!args.runId) {
      // Bulk mode requires at least one filter
      if (!flags.status && !flags.workflowName && !attributes) {
        logger.error(
          'Provide a run ID or use --status/--workflowName/--attribute to bulk cancel.\n' +
            'Examples:\n' +
            '  workflow cancel <run-id>\n' +
            '  workflow cancel --status=running\n' +
            '  workflow cancel --status=running --workflowName=myWorkflow\n' +
            '  workflow cancel --attribute campaignRunId=cmp_123'
        );
        process.exit(1);
        return;
      }

      const limitError = validateBulkCancelLimit(limit);
      if (limitError) {
        logger.error(limitError);
        process.exit(1);
        return;
      }
    }

    const world = await setupCliWorld(flags, this.config.version);
    if (!world) {
      throw new Error(
        'Failed to connect to backend. Check your configuration.'
      );
    }

    // Single-run cancel (existing behavior)
    if (args.runId) {
      await cancelRun(world, args.runId, {
        cancelReason: CLI_CANCEL_REASON,
      });
      logger.log(chalk.green(`Cancelled run ${args.runId}`));
      return;
    }

    const status = flags.status
      ? WorkflowRunStatusSchema.parse(flags.status)
      : undefined;

    const { exitCode } = await performBulkCancel({
      world,
      status,
      workflowName: flags.workflowName,
      attributes,
      limit,
      confirm: flags.confirm,
      logger,
      promptConfirm,
    });

    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  }
}

async function promptConfirm(message: string): Promise<boolean> {
  // Non-TTY: abort since user cannot confirm interactively (use -y/--confirm to skip prompt)
  if (!process.stdin.isTTY) {
    return false;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise<boolean>((resolve) => {
    rl.question(`${message} [y/N] `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}
