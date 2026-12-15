import { trace } from '@opentelemetry/api';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { resumeHook, start } from 'workflow/api';
import { allWorkflows } from '@/_workflows';

// In-deployment trigger for the benchmark runner
// (packages/core/e2e/benchmark.test.ts).
//
// The runner POSTs here instead of calling `start()` from the CI runner so that
// `clientStart` is stamped by the deployment's own clock, immediately before
// `start()` — putting the CI runner's request (and its path through
// api.vercel.com) entirely OUTSIDE the measured window. Calling `start()` from
// inside the deployment also engages the runtime's in-process fast paths
// (optimisticStart), matching how a real Vercel app triggers a workflow.
//
// The route returns as soon as the run is created; it never awaits the run
// (the 1020-step sequential scenario would exceed the function's max
// duration). The runner reads step timings back from `run.returnValue`.

const BENCH_WORKFLOW_FILE = 'workflows/97_bench.ts';

export async function POST(request: NextRequest) {
  let workflowFn: string;
  let args: unknown[];
  let runtime: 'node' | 'quickjs' | undefined;
  let benchmarkArm: 'node' | 'quickjs' | 'live' | undefined;
  try {
    const body = (await request.json()) as {
      workflowFn?: string;
      args?: unknown[];
      runtime?: unknown;
      arm?: unknown;
      hook?: string;
    };
    if (typeof body.hook === 'string' && body.hook.startsWith('trial-')) {
      await resumeHook(body.hook, Date.now());
      return NextResponse.json({ ok: true });
    }
    if (!body.workflowFn) {
      return NextResponse.json(
        { error: '`workflowFn` is required' },
        { status: 400 }
      );
    }
    workflowFn = body.workflowFn;
    args = body.args ?? [];
    if (
      body.runtime !== undefined &&
      body.runtime !== 'node' &&
      body.runtime !== 'quickjs'
    ) {
      return NextResponse.json(
        { error: 'Unknown benchmark runtime' },
        { status: 400 }
      );
    }
    runtime = body.runtime;
    if (body.arm === 'live' || body.arm === 'node' || body.arm === 'quickjs') {
      benchmarkArm = body.arm;
      runtime = benchmarkArm === 'node' ? 'node' : 'quickjs';
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const benchWorkflows = allWorkflows[BENCH_WORKFLOW_FILE] as Record<
    string,
    unknown
  >;
  const fn = benchWorkflows[workflowFn];
  if (typeof fn !== 'function') {
    return NextResponse.json(
      { error: `Benchmark workflow "${workflowFn}" not found` },
      { status: 404 }
    );
  }

  try {
    // Stamp the anchor on the deployment's clock, right before start(), so the
    // measured window contains none of the CI->ingress request path.
    const clientStart = Date.now();
    // @ts-expect-error - arbitrary call to a dynamically resolved workflow
    const run = await start(fn, args, { runtime, benchmarkArm });
    // Surface this request's trace id so the runner can log a benchmark run's
    // Datadog trace next to its run id, instead of anyone having to hunt for it
    // by deployment id / time window. The span is the one @vercel/otel opened
    // for this route invocation (see instrumentation.ts).
    //
    // Under the default WORKFLOW_TRACE_MODE=linked -- which is what this
    // deployment runs, since nothing sets the mode -- that trace is NOT the
    // whole run: each workflow/step invocation is its own trace root, and this
    // one holds the `workflow.start` span plus span links out to those roots.
    // So it is an entry point to the run (one hop through the links, which
    // Datadog renders), not a single trace containing every step's spans.
    const traceId = trace.getActiveSpan()?.spanContext().traceId;
    return NextResponse.json({ runId: run.runId, clientStart, traceId });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Failed to start benchmark workflow',
        details: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
