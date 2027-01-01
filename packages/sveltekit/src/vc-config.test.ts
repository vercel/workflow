import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getWorkflowQueueTrigger,
  WORKFLOW_QUEUE_TRIGGER,
} from '@workflow/builders';
import fs from 'fs-extra';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  stripWorkflowQueueTriggersFromConfig,
  vercelOutputPlugin,
} from './vc-config.js';

describe('stripWorkflowQueueTriggersFromConfig', () => {
  it('removes workflow queue triggers while preserving unrelated triggers', () => {
    const unrelatedTrigger = {
      type: 'queue/v2beta',
      topic: 'user-topic',
      consumer: 'default',
    };

    expect(
      stripWorkflowQueueTriggersFromConfig({
        runtime: 'nodejs',
        experimentalTriggers: [WORKFLOW_QUEUE_TRIGGER, unrelatedTrigger],
      })
    ).toEqual({
      runtime: 'nodejs',
      experimentalTriggers: [unrelatedTrigger],
    });
  });

  it('deletes experimentalTriggers when only workflow triggers remain', () => {
    expect(
      stripWorkflowQueueTriggersFromConfig({
        runtime: 'nodejs',
        experimentalTriggers: [WORKFLOW_QUEUE_TRIGGER],
      })
    ).toEqual({
      runtime: 'nodejs',
    });
  });

  it('leaves configs without workflow triggers unchanged', () => {
    const config = {
      runtime: 'nodejs',
      experimentalTriggers: [
        {
          type: 'queue/v2beta',
          topic: 'user-topic',
          consumer: 'default',
        },
      ],
    };

    expect(stripWorkflowQueueTriggersFromConfig(config)).toBe(config);
  });
});

describe('vercelOutputPlugin', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'workflow-vercel-'));
    onTestFinished(() => fs.removeSync(root));
    const functions = join(root, '.vercel/output/functions');
    const flow = join(functions, '.well-known/workflow/v1/flow');
    const file = join(`${flow}.func`, '.vc-config.json');
    const data = join(flow, '__data.json.func');
    return { root, functions, flow, file, data };
  }

  it.each([
    '0',
    'catchall',
  ])('isolates the trigger when the target is %s', async (name) => {
    const { root, functions, flow, file, data } = fixture();
    const plugin = vercelOutputPlugin(root);
    const source = join(functions, '![-]', `${name}.func`);
    const original = join(source, '.vc-config.json');
    fs.outputJsonSync(original, {
      runtime: 'nodejs24.x',
      experimentalTriggers: [WORKFLOW_QUEUE_TRIGGER],
    });
    fs.outputFileSync(join(source, 'index.js'), 'handler');
    fs.ensureDirSync(flow);
    fs.symlinkSync(source, `${flow}.func`, 'dir');
    fs.symlinkSync(source, data, 'dir');
    await plugin.buildApp.handler();
    expect(fs.readJsonSync(file)).toEqual({
      runtime: 'nodejs24.x',
      maxDuration: 'max',
      experimentalTriggers: [getWorkflowQueueTrigger()],
    });
    expect(fs.readFileSync(join(`${flow}.func`, 'index.js'), 'utf8')).toBe(
      'handler'
    );
    expect(fs.lstatSync(data, { throwIfNoEntry: false })).toBeUndefined();
    if (name === 'catchall') {
      expect(fs.readJsonSync(original)).toEqual({ runtime: 'nodejs24.x' });
    } else {
      expect(fs.existsSync(source)).toBe(false);
    }
  });

  it.each([
    'closeBundle',
    'buildApp',
  ] as const)('configures fresh output once when adaptation finishes in %s', async (hook) => {
    const { root, file } = fixture();
    const plugin = vercelOutputPlugin(root);
    expect(plugin.closeBundle).toMatchObject({
      order: 'post',
      sequential: true,
    });
    expect(plugin.buildApp.order).toBe('post');
    const early = hook === 'closeBundle' ? 'buildApp' : 'closeBundle';
    await plugin[early].handler();
    fs.outputJsonSync(file, { runtime: 'nodejs24.x' });
    const write = vi.spyOn(fs, 'writeJsonSync');
    onTestFinished(() => {
      write.mockRestore();
    });
    await plugin[hook].handler();
    expect(fs.readJsonSync(file).experimentalTriggers).toEqual([
      getWorkflowQueueTrigger(),
    ]);
    await plugin[early].handler();
    expect(write).toHaveBeenCalledOnce();
  });

  it('leaves stale Vercel output alone when building with another adapter', async () => {
    const { root, file } = fixture();
    fs.outputJsonSync(file, { runtime: 'nodejs24.x' });
    const plugin = vercelOutputPlugin(root);
    await plugin.buildApp.handler();
    expect(fs.readJsonSync(file)).toEqual({ runtime: 'nodejs24.x' });
  });

  it('delivers a queue callback without a body past the origin check', async () => {
    const { root, flow, file } = fixture();
    const plugin = vercelOutputPlugin(root);
    const handler = 'app/.svelte-kit/vercel-tmp/index.js';
    fs.outputJsonSync(file, { runtime: 'nodejs24.x', handler });
    fs.outputJsonSync(join(`${flow}.func`, 'package.json'), { type: 'module' });
    // Like SvelteKit 3: no content type and no matching Origin is a 403.
    fs.outputFileSync(
      join(`${flow}.func`, handler),
      `export default {
        async fetch(request) {
          if (!request.headers.get('content-type')) return new Response(null, { status: 403 });
          return Response.json({
            type: request.headers.get('content-type'),
            id: request.headers.get('ce-vqsmessageid'),
            body: await request.text(),
          });
        }
      };`
    );
    await plugin.buildApp.handler();

    const config = fs.readJsonSync(file);
    const entry = await import(
      pathToFileURL(join(`${flow}.func`, config.handler)).href
    );
    const send = (headers: Record<string, string>, body = '') =>
      entry.default.fetch(
        new Request('https://app.example/.well-known/workflow/v1/flow', {
          method: 'POST',
          headers,
          body: new TextEncoder().encode(body),
        })
      ) as Promise<Response>;
    const callback = {
      'ce-type': 'com.vercel.queue.v2beta',
      'ce-vqsmessageid': 'msg_1',
    };

    const redelivery = await send(callback);
    expect(redelivery.status).toBe(200);
    expect(await redelivery.json()).toMatchObject({ id: 'msg_1', body: '' });

    const first = await send(
      { ...callback, 'content-type': 'application/cbor' },
      'payload'
    );
    expect(await first.json()).toEqual({
      type: 'application/cbor',
      id: 'msg_1',
      body: 'payload',
    });

    // Not a queue callback: the origin check still applies.
    expect((await send({})).status).toBe(403);
  });
});
