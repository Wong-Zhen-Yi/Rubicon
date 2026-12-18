import type { TestContext } from 'node:test';

/** Node runs after hooks in registration order. Release resources before their parent directories. */
export function cleanupStack(t: TestContext) {
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  return stack;
}
