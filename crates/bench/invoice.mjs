// Compiled separately inside each guest. Both transports and the SDK handoff
// use the same application class and reducers.
export function configure(extensions) {
  const serialize = Symbol.for('workflow-serialize');
  const deserialize = Symbol.for('workflow-deserialize');
  class Invoice {
    #cents;
    constructor(cents, lines) {
      this.#cents = cents;
      this.lines = lines;
    }
    add(amount) {
      return new Invoice(this.#cents + amount, this.lines);
    }
    total() {
      return this.#cents;
    }
    static [serialize](invoice) {
      return { cents: invoice.#cents, lines: invoice.lines };
    }
    static [deserialize]({ cents, lines }) {
      return new Invoice(cents, lines);
    }
  }
  extensions.register('com.example.Invoice', 1, Invoice);
  return { Invoice };
}

export const lines = Array.from({ length: 128 }, (_, i) => ({
  sku: `line-${i}`,
  units: i + 1,
  price: 2.75,
  comment: 'Café ☕',
}));

export async function archive(invoice, { types }) {
  if (!(invoice instanceof types.Invoice))
    throw new Error('Missing invoice registration');
  const store = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('store');
  const receipt = await store(invoice.add(25));
  return receipt.add(1);
}

export function replayFixture(invoice, extensions) {
  const input = extensions.reduce(invoice);
  const history = [
    {
      turn: { now_ms: 0, jobs: [] },
      effects: [
        {
          Step: {
            id: 0,
            name: 'store',
            input: extensions.reduce(invoice.add(25)),
          },
        },
      ],
      result: null,
    },
  ];
  const turn = {
    now_ms: 1,
    jobs: [{ Step: { id: 0, value: extensions.reduce(invoice.add(30)) } }],
  };
  return { input, history, turn, expected: invoice.lines };
}
