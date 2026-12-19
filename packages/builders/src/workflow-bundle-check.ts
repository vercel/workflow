import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { WorkflowBuildError } from '@workflow/errors';
import type * as esbuild from 'esbuild';
import { BaseBuilder } from './base-builder.js';
import type { StandaloneConfig } from './types.js';

export interface WorkflowBundleCheckIssue {
  /** The error message, including any import chain or hint. */
  text: string;
  /** Where the problem is, relative to the working directory, when known. */
  location?: {
    file: string;
    line: number;
    column: number;
    lineText: string;
  };
}

export interface WorkflowBundleCheckResult {
  /** Workflow files found, relative to the working directory. */
  workflowFiles: string[];
  /** Problems that would fail `workflow build` or a framework build. */
  errors: WorkflowBundleCheckIssue[];
}

export interface WorkflowBundleCheckOptions {
  /** Project directory; workflow files are discovered below `dirs` in it. */
  workingDir: string;
  /** Directories to search for workflow files. Defaults to the whole project. */
  dirs?: string[];
  /** See {@link StandaloneConfig.projectRoot}. */
  projectRoot?: string;
}

function isBuildFailure(error: unknown): error is esbuild.BuildFailure {
  return (
    error instanceof Error &&
    Array.isArray((error as Partial<esbuild.BuildFailure>).errors)
  );
}

function toIssue(message: esbuild.Message): WorkflowBundleCheckIssue {
  const { location } = message;
  return {
    text: message.text,
    ...(location && {
      location: {
        file: location.file,
        line: location.line,
        column: location.column,
        lineText: location.lineText,
      },
    }),
  };
}

class WorkflowBundleChecker extends BaseBuilder {
  protected override workflowsBundleLogLevel: esbuild.LogLevel = 'silent';

  async build(): Promise<void> {
    await this.check();
  }

  async check(): Promise<WorkflowBundleCheckResult> {
    const { workingDir } = this.config;
    const inputFiles = await this.getInputFiles();
    const tsconfigPath = await this.findTsConfigPath();
    const discoveredEntries = await this.discoverEntries(
      inputFiles,
      workingDir,
      tsconfigPath
    );
    const workflowFiles = [...discoveredEntries.discoveredWorkflows]
      .map((file) => relative(workingDir, file).replace(/\\/g, '/'))
      .sort();
    if (workflowFiles.length === 0) {
      return { workflowFiles, errors: [] };
    }

    // The bundle stays in memory; only the builder's debug file lands here.
    const outdir = await mkdtemp(join(tmpdir(), 'workflow-bundle-check-'));
    try {
      await this.createWorkflowsBundle({
        inputFiles,
        outfile: join(outdir, 'flow.js'),
        bundleFinalOutput: false,
        interimOnly: true,
        keepInterimBundleContext: false,
        tsconfigPath,
        discoveredEntries,
      });
      return { workflowFiles, errors: [] };
    } catch (error) {
      if (isBuildFailure(error)) {
        return { workflowFiles, errors: error.errors.map(toIssue) };
      }
      // The sandbox and `@workflow/core` copy checks, with their hint.
      if (WorkflowBuildError.is(error)) {
        return { workflowFiles, errors: [{ text: error.message }] };
      }
      throw error;
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  }
}

/**
 * Builds the workflow bundle in memory and runs the checks a real build runs
 * on it: Node.js and Bun modules reached from workflow code, imports the
 * workflow sandbox cannot load, and conflicting `@workflow/core` copies.
 * Nothing is written to the project beyond what any build writes for the SWC
 * cache (`.swc/`, and a `/.swc` line in `.gitignore`). Use it in CI to catch
 * these errors without a framework build.
 */
export async function checkWorkflowBundle({
  workingDir,
  dirs = ['.'],
  projectRoot,
}: WorkflowBundleCheckOptions): Promise<WorkflowBundleCheckResult> {
  const config: StandaloneConfig = {
    buildTarget: 'standalone',
    workingDir,
    dirs,
    ...(projectRoot && { projectRoot }),
    stepsBundlePath: '',
    workflowsBundlePath: '',
    webhookBundlePath: '',
    sourcemap: false,
    suppressCreateWorkflowsBundleLogs: true,
  };
  return new WorkflowBundleChecker(config).check();
}
