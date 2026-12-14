import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttributePanel } from '../src/components/sidebar/attribute-panel.js';

const render = (data: Record<string, unknown>): string =>
  renderToStaticMarkup(createElement(AttributePanel, { data }));

/**
 * `vercelId` is the key the analytics read contract stores a flow-function
 * invocation's request id under (the SDK sends it as `requestId`). The panel
 * surfaces it as "Request ID" to match what Vercel Logs calls the value, since
 * this panel's View Logs button is where a reader takes it next.
 */
describe('AttributePanel request id', () => {
  it('renders vercelId as a copyable "Request ID" row', () => {
    const markup = render({
      stepId: 'step_1',
      vercelId: 'iad1::abc-123-def',
    });

    expect(markup).toContain('Request ID');
    expect(markup).toContain('iad1::abc-123-def');
    // Copy affordance, matching the other opaque ids in this section.
    expect(markup).toContain('aria-label="Copy Request ID"');
  });

  it('places Request ID above the coarser Compute Instance ID', () => {
    const markup = render({
      stepId: 'step_1',
      deploymentId: 'dpl_1',
      computeInstanceId: 'cinst_01JQ',
      vercelId: 'iad1::abc-123-def',
    });

    expect(markup.indexOf('Request ID')).toBeGreaterThan(
      markup.indexOf('Deployment ID')
    );
    expect(markup.indexOf('Request ID')).toBeLessThan(
      markup.indexOf('Compute Instance ID')
    );
  });

  /**
   * The analytics schemas type both provenance ids as nullable, and the panel
   * only drops a row whose display fn returns `null` — so stringifying an
   * absent value would render the literal text "null" beside the label.
   */
  it('omits provenance rows whose analytics value is null', () => {
    const markup = render({
      stepId: 'step_1',
      vercelId: null,
      computeInstanceId: null,
    });

    expect(markup).not.toContain('Request ID');
    expect(markup).not.toContain('Compute Instance ID');
    expect(markup).toContain('step_1');
  });
});

/**
 * Rows are ordered by their position in the panel's explicit `attributeOrder`
 * list. Keys missing from that list sorted ahead of every listed key, because
 * `indexOf`'s `-1` miss is truthy and so defeated the `|| 0` fallback meant to
 * catch it — which put a failed step's Error Code above its own name.
 */
describe('AttributePanel row ordering', () => {
  it("keeps a failed step's Error Code below its identity rows", () => {
    const markup = render({
      stepId: 'step_1',
      stepName: 'step//./src/workflows/order//processPayment',
      status: 'failed',
      errorCode: 'USER_ERROR',
    });

    expect(markup).toContain('Error Code');
    expect(markup.indexOf('Error Code')).toBeGreaterThan(
      markup.indexOf('Module')
    );
    expect(markup.indexOf('Error Code')).toBeGreaterThan(
      markup.indexOf('Step ID')
    );
  });

  it('keeps a hook’s classification flags below its token', () => {
    const markup = render({
      hookId: 'hook_1',
      token: 'tok_1',
      isWebhook: true,
      isSystem: false,
    });

    expect(markup.indexOf('isWebhook')).toBeGreaterThan(
      markup.indexOf('Token')
    );
    expect(markup.indexOf('isWebhook')).toBeGreaterThan(
      markup.indexOf('Hook ID')
    );
  });

  it('renders rate limit metadata rows with formatted period', () => {
    const markup = render({
      rateId: 'rate_01KSG94DWMWZRQBK04D3GS2CAQ',
      key: 'openai',
      limit: 60,
      periodMs: 60_000,
      burst: 5,
      lateWakes: 2,
      reason: 'max_wait',
      acquireAt: new Date('2026-01-01T00:00:05.000Z'),
      expiresAt: new Date('2026-01-01T00:01:00.000Z'),
    });

    expect(markup).toContain('Rate Limit ID');
    expect(markup).toContain('rate_01KSG94DWMWZRQBK04D3GS2CAQ');
    expect(markup).toContain('Key');
    expect(markup).toContain('openai');
    expect(markup).toContain('Limit');
    expect(markup).toContain('60');
    expect(markup).toContain('Period');
    expect(markup).toContain('1m');
    expect(markup).toContain('Burst');
    expect(markup).toContain('Late Wakes');
    expect(markup).toContain('Failure Reason');
    expect(markup).toContain('max_wait');
    expect(markup).toContain('Acquire At');
    expect(markup).toContain('Expires At');
  });

  it('renders the Error card with a clickable docs link for failed rate spans', () => {
    const markup = render({
      rateId: 'rate_01KSG94DWMWZRQBK04D3GS2CAQ',
      key: 'sms-maxwait-fail-demo1',
      reason: 'max_wait',
      error: {
        message:
          'Rate limit "sms-maxwait-fail-demo1" has no slot within the call\'s maxWait\n╰▶ docs: https://workflow-sdk.dev/docs/errors/rate-limit-max-wait',
      },
    });

    expect(markup).toContain('Copy error');
    expect(markup).toContain(
      'href="https://workflow-sdk.dev/docs/errors/rate-limit-max-wait"'
    );
  });

  it('renders lock metadata rows and the Error card for a failed lock', () => {
    const markup = render({
      lockId: 'lock_01KSG94DWMWZRQBK04D3GS2CAQ',
      key: 'db-migrations',
      outcome: 'Released after its lease expired',
      concurrency: 2,
      leaseTtlMs: 60_000,
      fencingToken: 7,
      released: false,
      leaseExpired: true,
      acquiredAt: new Date('2026-01-01T00:00:02.000Z'),
      leaseExpiresAt: new Date('2026-01-01T00:01:02.000Z'),
      releasedAt: new Date('2026-01-01T00:01:05.000Z'),
      error: {
        message:
          'Lock "db-migrations" has too many calls waiting for it already\n╰▶ docs: https://workflow-sdk.dev/err/lock-waitlist-full',
      },
    });

    expect(markup).toContain('Lock ID');
    expect(markup).toContain('aria-label="Copy Lock ID"');
    expect(markup).toContain('Outcome');
    expect(markup).toContain('Released after its lease expired');
    expect(markup).toContain('Concurrency');
    expect(markup).toContain('Lease');
    expect(markup).toContain('1m');
    expect(markup).toContain('Fencing Token');
    expect(markup).toContain('Held Until Release');
    expect(markup).toContain('Lease Expired');
    expect(markup).toContain('Lease Expires');
    expect(markup).toContain(
      'href="https://workflow-sdk.dev/err/lock-waitlist-full"'
    );
  });
});
