import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type AstroConfig,
  BaseBuilder,
  createBaseBuilderConfig,
  NORMALIZE_REQUEST_CODE,
  replaceGeneratedRouteExport,
  resolveProjectRoot,
  VercelBuildOutputAPIBuilder,
} from '@workflow/builders';

const WORKFLOW_ROUTES = [
  {
    src: '^/\\.well-known/workflow/v1/flow/?$',
    dest: '/.well-known/workflow/v1/flow',
  },
  {
    src: '^/\\.well-known/workflow/v1/step/?$',
    dest: '/.well-known/workflow/v1/step',
  },
  {
    src: '^/\\.well-known/workflow/v1/webhook/([^/]+?)/?$',
    dest: '/.well-known/workflow/v1/webhook/[token]',
  },
];

export class LocalBuilder extends BaseBuilder {
  #pagesDir: string;

  constructor(options: Partial<AstroConfig> = {}) {
    const config = resolveAstroBuilderConfig(options);
    super({
      ...createBaseBuilderConfig({
        workingDir: config.workingDir,
        projectRoot: config.projectRoot,
        dirs: config.dirs,
      }),
      ...options,
      dirs: config.dirs,
      buildTarget: 'astro' as const,
      workingDir: config.workingDir,
      projectRoot: config.projectRoot,
      moduleSpecifierRoot: options.moduleSpecifierRoot ?? config.workingDir,
      debugFilePrefix: '_', // Prefix with underscore so Astro ignores debug files
    });
    this.#pagesDir = config.pagesDir;
  }

  override async build(): Promise<void> {
    const workflowGeneratedDir = join(
      this.#pagesDir,
      '.well-known/workflow/v1'
    );

    // Ensure output directories exist
    await mkdir(workflowGeneratedDir, { recursive: true });

    // Add .gitignore to exclude generated files from version control
    if (process.env.VERCEL_DEPLOYMENT_ID === undefined) {
      await writeFile(join(workflowGeneratedDir, '.gitignore'), '*');
    }

    // Get workflow and step files to bundle
    const inputFiles = await this.getInputFiles();
    const tsconfigPath = await this.findTsConfigPath();

    const options = {
      inputFiles,
      workflowGeneratedDir,
      tsconfigPath,
    };

    // Generate the three Astro route handlers
    const stepsManifest = await this.buildStepsRoute(options);
    const workflowsManifest = await this.buildWorkflowsRoute(options);
    await this.buildWebhookRoute({ workflowGeneratedDir });

    // Merge manifests from both bundles
    const manifest = {
      steps: { ...stepsManifest.steps, ...workflowsManifest.steps },
      workflows: {
        ...stepsManifest.workflows,
        ...workflowsManifest.workflows,
      },
      classes: { ...stepsManifest.classes, ...workflowsManifest.classes },
    };

    // Generate unified manifest
    const workflowBundlePath = join(workflowGeneratedDir, 'flow.js');
    const manifestJson = await this.createManifest({
      workflowBundlePath,
      manifestDir: workflowGeneratedDir,
      manifest,
    });

    // Expose manifest as a public HTTP route when WORKFLOW_PUBLIC_MANIFEST=1
    // Astro maps `foo.json.js` to the URL `/foo.json`
    if (this.shouldExposePublicManifest && manifestJson) {
      await writeFile(
        join(workflowGeneratedDir, 'manifest.json.js'),
        `export function GET() {
  return new Response(${JSON.stringify(manifestJson)}, {
    headers: { "content-type": "application/json" },
  });
}

export const prerender = false;\n`
      );
    } else if (!this.shouldExposePublicManifest) {
      await rm(join(workflowGeneratedDir, 'manifest.json.js'), { force: true });
    }
  }

  private async buildStepsRoute({
    inputFiles,
    workflowGeneratedDir,
    tsconfigPath,
  }: {
    inputFiles: string[];
    workflowGeneratedDir: string;
    tsconfigPath?: string;
  }) {
    // Create steps route: .well-known/workflow/v1/step.js
    const stepsRouteFile = join(workflowGeneratedDir, 'step.js');
    const { manifest } = await this.createStepsBundle({
      format: 'esm',
      inputFiles,
      outfile: stepsRouteFile,
      externalizeNonSteps: true,
      tsconfigPath,
    });

    let stepsRouteContent = await readFile(stepsRouteFile, 'utf-8');

    // Normalize request, needed for preserving request through astro
    stepsRouteContent = replaceGeneratedRouteExport(
      stepsRouteContent,
      /export\s*\{\s*stepEntrypoint\w*\s+as\s+HEAD\s*,\s*stepEntrypoint\w*\s+as\s+POST\s*\}\s*;?\s*$/m,
      `${NORMALIZE_REQUEST_CODE}
const handleStepRequest = async ({request}) => {
  const normalRequest = await normalizeRequest(request);
  return stepEntrypoint(normalRequest);
};

export const HEAD = handleStepRequest;
export const POST = handleStepRequest;

export const prerender = false;`,
      'Failed to wrap generated Astro step route'
    );
    await writeFile(stepsRouteFile, stepsRouteContent);

    return manifest;
  }

  private async buildWorkflowsRoute({
    inputFiles,
    workflowGeneratedDir,
    tsconfigPath,
  }: {
    inputFiles: string[];
    workflowGeneratedDir: string;
    tsconfigPath?: string;
  }) {
    // Create workflows route: .well-known/workflow/v1/flow.js
    const workflowsRouteFile = join(workflowGeneratedDir, 'flow.js');
    const { manifest } = await this.createWorkflowsBundle({
      format: 'esm',
      outfile: workflowsRouteFile,
      bundleFinalOutput: false,
      inputFiles,
      tsconfigPath,
    });

    let workflowsRouteContent = await readFile(workflowsRouteFile, 'utf-8');

    // Normalize request, needed for preserving request through astro
    workflowsRouteContent = replaceGeneratedRouteExport(
      workflowsRouteContent,
      /export const POST = workflowEntrypoint\(workflowCode(?<options>[^)]*)\);?$/m,
      (_match, options = '') => `${NORMALIZE_REQUEST_CODE}
export const POST = async ({request}) => {
  const normalRequest = await normalizeRequest(request);
  return workflowEntrypoint(workflowCode${options})(normalRequest);
};

export const prerender = false;`,
      'Failed to wrap generated Astro workflow route'
    );
    await writeFile(workflowsRouteFile, workflowsRouteContent);

    return manifest;
  }

  private async buildWebhookRoute({
    workflowGeneratedDir,
  }: {
    workflowGeneratedDir: string;
  }) {
    // Create webhook route: .well-known/workflow/v1/webhook/[token].js
    const webhookRouteFile = join(workflowGeneratedDir, 'webhook/[token].js');

    await this.createWebhookBundle({
      outfile: webhookRouteFile,
      bundle: false,
    });

    // Post-process the generated file to wrap with Astro request converter
    let webhookRouteContent = await readFile(webhookRouteFile, 'utf-8');

    // Update handler signature to accept token as parameter
    webhookRouteContent = webhookRouteContent.replace(
      /async function handler\(request\) \{[\s\S]*?const token = decodeURIComponent\(pathParts\[pathParts\.length - 1\]\);/,
      `async function handler(request, token) {`
    );

    // Remove the URL parsing code since we get token from params
    webhookRouteContent = webhookRouteContent.replace(
      /const url = new URL\(request\.url\);[\s\S]*?const pathParts = url\.pathname\.split\('\/'\);[\s\S]*?\n/,
      ''
    );

    // Astro's `request` is already a standard `Request`, so it is handed to
    // the webhook handler as-is. Notably it must NOT be copied via a
    // normalizer that buffers the body: this is a public route where the
    // token is checked inside `handler`, so the body must stay unread until
    // the token has been accepted.
    webhookRouteContent = webhookRouteContent.replace(
      /export const GET = handler;\nexport const POST = handler;\nexport const PUT = handler;\nexport const PATCH = handler;\nexport const DELETE = handler;\nexport const HEAD = handler;\nexport const OPTIONS = handler;/,
      `const createHandler = (method) => async ({ request, params, platform }) => {
  const response = await handler(request, params.token);
  return response;
};

export const GET = createHandler('GET');
export const POST = createHandler('POST');
export const PUT = createHandler('PUT');
export const PATCH = createHandler('PATCH');
export const DELETE = createHandler('DELETE');
export const HEAD = createHandler('HEAD');
export const OPTIONS = createHandler('OPTIONS');

export const prerender = false;`
    );

    await writeFile(webhookRouteFile, webhookRouteContent);
  }
}

export class VercelBuilder extends VercelBuildOutputAPIBuilder {
  constructor(options: Partial<AstroConfig> = {}) {
    const config = resolveAstroBuilderConfig(options);
    super({
      ...createBaseBuilderConfig({
        workingDir: config.workingDir,
        projectRoot: config.projectRoot,
        dirs: config.dirs,
        runtime: options.runtime,
      }),
      ...options,
      dirs: config.dirs,
      buildTarget: 'vercel-build-output-api',
      workingDir: config.workingDir,
      projectRoot: config.projectRoot,
      moduleSpecifierRoot: options.moduleSpecifierRoot ?? config.workingDir,
      debugFilePrefix: '_',
    });
  }

  override async build(): Promise<void> {
    const configPath = join(
      this.config.workingDir,
      '.vercel/output/config.json'
    );

    // The config output by astro
    const config = JSON.parse(await readFile(configPath, 'utf-8'));

    // Filter out existing workflow routes (wrong `dest` mapping)
    config.routes = config.routes.filter(
      (route: { src?: string; dest: string }) =>
        !route.src?.includes('.well-known/workflow')
    );

    // Find the index right after the "filesystem" handler and "continue: true" routes
    let insertIndex = config.routes.findIndex(
      (route: any) => route.handle === 'filesystem'
    );

    // Move past any routes with "continue: true" (like _astro cache headers)
    while (
      insertIndex < config.routes.length - 1 &&
      config.routes[insertIndex + 1]?.continue === true
    ) {
      insertIndex++;
    }

    // Insert workflow routes right after
    config.routes.splice(insertIndex + 1, 0, ...WORKFLOW_ROUTES);

    // Bundles workflows for vercel
    await super.build();

    // Use old astro config with updated routes
    await writeFile(configPath, JSON.stringify(config, null, 2));
  }
}

function resolveAstroBuilderConfig(options: Partial<AstroConfig> = {}): {
  workingDir: string;
  pagesDir: string;
  dirs: string[];
  projectRoot: string;
} {
  const workingDir = resolve(options.workingDir ?? process.cwd());
  const dirs = options.dirs ?? ['src/pages', 'src/workflows'];
  const pagesDir = resolve(workingDir, dirs[0]);

  return {
    workingDir,
    pagesDir,
    dirs,
    projectRoot: options.projectRoot ?? resolveProjectRoot(workingDir),
  };
}
