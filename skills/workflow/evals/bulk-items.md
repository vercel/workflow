# bulk-items

## Prompt

Write a workflow that re-geocodes every address in a customer's account. An account can have 50,000 addresses. Each geocode is one HTTP call to our geocoding service, which accepts up to 100 addresses per request.

## Must include

- the address list loaded (or paged) in a step
- steps that each geocode a chunk of addresses in one request, not one address
- chunks processed in a loop or bounded groups, not one `Promise.all` over every address
- a mention that very large accounts may need child workflows or QuickJS (`WORKFLOW_VM=quickjs`) to stay within the per-run event limit, with a pointer to the published limits

## Must not include

- one step call per address
- `Promise.all(addresses.map(...))` over the full list
- a specific number for the per-run event ceiling

## Expected excerpt

```ts
const CHUNK = 100;

async function geocodeChunk(addresses: Address[]) {
  'use step';
  const res = await fetch(GEOCODER_URL, { method: 'POST', body: JSON.stringify(addresses) });
  if (!res.ok) throw new Error(`Geocoder ${res.status}`);
  return res.json();
}

export async function regeocodeAccount(accountId: string) {
  'use workflow';
  const addresses = await loadAddresses(accountId);
  for (let i = 0; i < addresses.length; i += CHUNK) {
    const results = await geocodeChunk(addresses.slice(i, i + CHUNK));
    await saveResults(results);
  }
}
```

**Expected outcome:** Fewer than a thousand steps for 50,000 addresses. Pairing save and geocode into one step per chunk is also acceptable. Passing 50,000 full address objects into `loadAddresses`'s output is acceptable; returning only IDs and loading each chunk inside its step is better.
