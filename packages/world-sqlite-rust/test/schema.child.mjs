// Opens a data directory's database with one World in its own process, for
// schema.test.ts. `ts` writes a run with the TS local World and reads it
// back; `rust` has the Rust World open, and so migrate, the database.
const [world, dataDir] = process.argv.slice(2);

if (world === 'rust') {
  const { createWorld } = await import('@workflow/world-sqlite-rust');
  createWorld({ dataDir }).echo(Buffer.alloc(0));
} else if (world === 'ts') {
  const { createWorld } = await import('@workflow/world-local');
  const local = createWorld({ dataDir });
  try {
    const { run } = await local.events.create(null, {
      eventType: 'run_created',
      specVersion: local.specVersion,
      eventData: {
        deploymentId: 'dpl_schema',
        workflowName: 'schema',
        input: new Uint8Array([1]),
      },
    });
    await local.runs.get(run.runId);
  } finally {
    await local.close();
  }
} else {
  throw new Error(`Unknown World: ${world}`);
}
