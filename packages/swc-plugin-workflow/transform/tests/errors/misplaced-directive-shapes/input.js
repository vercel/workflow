// A directive that is not the first statement is an error in every function
// shape, not just function declarations.
export const arrowStep = async () => {
  const x = 42;
  // Error: directive must be at the top of the function
  'use step';
  return x;
};

export const obj = {
  async method() {
    await Promise.resolve();
    // Error: directive must be at the top of the function
    'use step';
  },
  arrowProp: async () => {
    const y = 1;
    // Error: directive must be at the top of the function
    'use step';
    return y;
  },
};

export class Service {
  static async run() {
    const z = 1;
    // Error: directive must be at the top of the function
    'use step';
    return z;
  }
}

export async function outerWorkflow() {
  'use workflow';
  const nested = async () => {
    const value = 1;
    // Error: directive must be at the top of the function
    'use step';
    return value;
  };
  return nested();
}
