import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BaseBuilder } from './base-builder.js';
import { STEP_QUEUE_TRIGGER, WORKFLOW_QUEUE_TRIGGER } from './constants.js';
import { removeGeneratedDir } from './remove-generated-dir.js';

export class VercelBuildOutputAPIBuilder extends BaseBuilder {
  async build(): Promise<void> {
    const outputDir = resolve(this.config.workingDir, '.vercel/output');
    const functionsDir = join(outputDir, 'functions');
    const workflowGeneratedDir = join(functionsDir, '.well-known/workflow/v1');

    // Ensure output directories exist
    await mkdir(workflowGeneratedDir, { recursive: true });

    const inputFiles = await this.getInputFiles();
    const tsconfigPath = await this.findTsConfigPath();
    const options = {
      inputFiles,
      workflowGeneratedDir,
      tsconfigPath,
    };
    const stepsManifest = await this.buildStepsFunction(options);
    const workflowsManifest = await this.buildWorkflowsFunction(options);
    await this.buildWebhookFunction(options);
    await this.createBuildOutputConfig(outputDir);

    // Merge manifests from both bundles
    const manifest = {
      steps: { ...stepsManifest.steps, ...workflowsManifest.steps },
      workflows: { ...stepsManifest.workflows, ...workflowsManifest.workflows },
      classes: { ...stepsManifest.classes, ...workflowsManifest.classes },
    };

    // Generate unified manifest
    const workflowBundlePath = join(workflowGeneratedDir, 'flow.func/index.js');
    const manifestJson = await this.createManifest({
      workflowBundlePath,
      manifestDir: workflowGeneratedDir,
      manifest,
    });

    // Expose manifest as a static file when WORKFLOW_PUBLIC_MANIFEST=1.
    // Vercel Build Output API serves static files from .vercel/output/static/
    const staticManifestDir = join(outputDir, 'static/.well-known/workflow/v1');
    if (this.shouldExposePublicManifest && manifestJson) {
      await mkdir(staticManifestDir, { recursive: true });
      if (process.env.VERCEL_DEPLOYMENT_ID === undefined) {
        await writeFile(join(staticManifestDir, '.gitignore'), '*');
      }
      await copyFile(
        join(workflowGeneratedDir, 'manifest.json'),
        join(staticManifestDir, 'manifest.json')
      );
    } else if (!this.shouldExposePublicManifest) {
      await removeGeneratedDir(staticManifestDir);
    }

    await this.createClientLibrary();
  }

  private async buildStepsFunction({
    inputFiles,
    workflowGeneratedDir,
    tsconfigPath,
  }: {
    inputFiles: string[];
    workflowGeneratedDir: string;
    tsconfigPath?: string;
  }) {
    this.logBaseBuilderInfo('Creating Vercel Build Output API steps function');
    const stepsFuncDir = join(workflowGeneratedDir, 'step.func');
    await mkdir(stepsFuncDir, { recursive: true });

    // Create steps bundle
    const { manifest } = await this.createStepsBundle({
      inputFiles,
      outfile: join(stepsFuncDir, 'index.js'),
      tsconfigPath,
    });

    // Create package.json and .vc-config.json for steps function
    await this.createPackageJson(stepsFuncDir, 'commonjs');
    await this.createVcConfig(stepsFuncDir, {
      shouldAddSourcemapSupport: true,
      maxDuration: 'max',
      experimentalTriggers: [STEP_QUEUE_TRIGGER],
      runtime: this.config.runtime,
    });

    return manifest;
  }

  private async buildWorkflowsFunction({
    inputFiles,
    workflowGeneratedDir,
    tsconfigPath,
  }: {
    inputFiles: string[];
    workflowGeneratedDir: string;
    tsconfigPath?: string;
  }) {
    this.logBaseBuilderInfo(
      'Creating Vercel Build Output API workflows function'
    );
    const workflowsFuncDir = join(workflowGeneratedDir, 'flow.func');
    await mkdir(workflowsFuncDir, { recursive: true });

    const { manifest } = await this.createWorkflowsBundle({
      outfile: join(workflowsFuncDir, 'index.js'),
      inputFiles,
      tsconfigPath,
    });

    // Create package.json and .vc-config.json for workflows function
    await this.createPackageJson(workflowsFuncDir, 'commonjs');
    await this.createVcConfig(workflowsFuncDir, {
      maxDuration: 'max',
      experimentalTriggers: [WORKFLOW_QUEUE_TRIGGER],
      runtime: this.config.runtime,
    });

    return manifest;
  }

  private async buildWebhookFunction({
    workflowGeneratedDir,
    bundle = true,
  }: {
    workflowGeneratedDir: string;
    bundle?: boolean;
  }): Promise<void> {
    this.logBaseBuilderInfo(
      'Creating Vercel Build Output API webhook function'
    );
    const webhookFuncDir = join(workflowGeneratedDir, 'webhook/[token].func');

    // Bundle the webhook route with dependencies resolved
    await this.createWebhookBundle({
      outfile: join(webhookFuncDir, 'index.js'),
      bundle, // Build Output API needs bundling (except in tests)
    });

    // Create package.json and .vc-config.json for webhook function
    await this.createPackageJson(webhookFuncDir, 'commonjs');
    await this.createVcConfig(webhookFuncDir, {
      shouldAddHelpers: false,
      runtime: this.config.runtime,
    });
  }

  private async createBuildOutputConfig(outputDir: string): Promise<void> {
    // Create config.json for Build Output API
    const buildOutputConfig = {
      version: 3,
      routes: [
        {
          src: '^\\/\\.well-known\\/workflow\\/v1\\/webhook\\/([^\\/]+)$',
          dest: '/.well-known/workflow/v1/webhook/[token]',
        },
      ],
    };

    await writeFile(
      join(outputDir, 'config.json'),
      JSON.stringify(buildOutputConfig, null, 2)
    );

    this.logBaseBuilderInfo(`Build Output API created at ${outputDir}`);
    this.logBaseBuilderInfo(
      'Steps function available at /.well-known/workflow/v1/step'
    );
    this.logBaseBuilderInfo(
      'Workflows function available at /.well-known/workflow/v1/flow'
    );
    this.logBaseBuilderInfo(
      'Webhook function available at /.well-known/workflow/v1/webhook/[token]'
    );
  }
}
