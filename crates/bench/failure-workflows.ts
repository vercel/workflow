import { FatalError } from 'workflow';

async function decline() {
  'use step';
  const error = new FatalError('card declined');
  error.cause = new TypeError('invalid card');
  throw error;
}

export async function payment(mode: string) {
  'use workflow';
  if (mode === 'workflow') throw new TypeError('invalid order');
  try {
    await decline();
  } catch (error) {
    if (mode !== 'catch' || !FatalError.is(error)) throw error;
    const cause = error.cause as Error;
    return [error.name, error.message, cause.name, cause.message];
  }
  throw new Error('expected step rejection');
}
