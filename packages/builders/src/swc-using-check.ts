import { parseSync } from '@swc/core';

// @swc/core 1.15.46 and later (all of 1.16 so far) lower `using` with a
// helper that renames its `_SuppressedError` binding to `_SuppressedError1`
// but still calls `new _SuppressedError(...)`
// (https://github.com/swc-project/swc/issues/12531). When a disposer throws
// while the block is already throwing, that call throws a ReferenceError and
// both real errors are lost.
const BROKEN_CALL = 'new _SuppressedError(';
const DECLARATION = /\b(?:var|let|const)\s+_SuppressedError\s*=/;

/** Hook factories whose disposers never throw. */
const HOOK_FACTORIES = new Set(['createHook', 'createWebhook']);

const warnedFiles = new Set<string>();

/**
 * The last `hasNonHookUsing` answer per file, so a rebuild of a hook-only
 * file doesn't parse it again until its source changes.
 */
const nonHookUsingByFile = new Map<
  string,
  { source: string; value: boolean }
>();

/** Whether swc's output carries the broken `using` helper. */
export function hasBrokenSwcUsingHelper(code: string): boolean {
  return code.includes(BROKEN_CALL) && !DECLARATION.test(code);
}

type Node = { type?: string; [key: string]: unknown };

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null;
}

function walk(node: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key !== 'span') walk(node[key], visit);
  }
}

function identifierName(node: unknown): string | undefined {
  return isNode(node) && node.type === 'Identifier'
    ? (node.value as string)
    : undefined;
}

/**
 * Whether a `using` initializer creates a Workflow hook: `createHook(...)` or
 * `createWebhook(...)`, also through a namespace import (`wf.createHook(...)`),
 * or `.create(...)` on a hook from `defineHook(...)`. A hook defined in
 * another file is recognized by its name ending in "hook", as in the docs
 * (`approvalHook.create(...)`).
 */
function isHookInitializer(init: unknown, definedHooks: Set<string>): boolean {
  let expression = init;
  if (isNode(expression) && expression.type === 'AwaitExpression') {
    expression = expression.argument;
  }
  if (!isNode(expression) || expression.type !== 'CallExpression') {
    return false;
  }
  const callee = expression.callee;
  const name = identifierName(callee);
  if (name) return HOOK_FACTORIES.has(name);
  if (!isNode(callee) || callee.type !== 'MemberExpression') return false;
  const method = identifierName(callee.property);
  if (method && HOOK_FACTORIES.has(method)) return true;
  if (method !== 'create') return false;
  const object = identifierName(callee.object);
  return (
    object !== undefined && (definedHooks.has(object) || /hook$/i.test(object))
  );
}

/**
 * Whether `source` has a `using` declaration that isn't a Workflow hook, so
 * its disposer may throw. If `source` can't be parsed, assume it does.
 */
export function hasNonHookUsing(source: string, filename: string): boolean {
  let program: unknown;
  try {
    program = parseSync(source, {
      syntax: /\.[cm]?tsx?$/.test(filename) ? 'typescript' : 'ecmascript',
      tsx: filename.endsWith('.tsx'),
      jsx: filename.endsWith('.jsx'),
      explicitResourceManagement: true,
      decorators: true,
    } as Parameters<typeof parseSync>[1]);
  } catch {
    return true;
  }
  const definedHooks = new Set<string>();
  const usingInitializers: unknown[] = [];
  walk(program, (node) => {
    const hook = definedHookName(node);
    if (hook) definedHooks.add(hook);
    usingInitializers.push(...usingDeclarationInitializers(node));
  });
  return usingInitializers.some(
    (init) => !isHookInitializer(init, definedHooks)
  );
}

/** The name `node` binds to `defineHook(...)`, if it's such a declarator. */
function definedHookName(node: Node): string | undefined {
  if (node.type !== 'VariableDeclarator') return undefined;
  const init = node.init;
  const isDefineHook =
    isNode(init) &&
    init.type === 'CallExpression' &&
    identifierName(init.callee) === 'defineHook';
  return isDefineHook ? identifierName(node.id) : undefined;
}

/** The initializers of `node`, if it's a `using` declaration. */
function usingDeclarationInitializers(node: Node): unknown[] {
  if (node.type !== 'UsingDeclaration' || !Array.isArray(node.decls)) {
    return [];
  }
  return node.decls.filter(isNode).map((decl) => decl.init);
}

/**
 * Warn, once per file, when swc lowered `using` in `filename` with the broken
 * helper and the file has a `using` other than a Workflow hook (hook
 * disposers never throw, so they can't hit the bug). Returns whether it
 * warned or had warned for this file before.
 */
export function warnIfSwcUsingHelperIsBroken(
  code: string,
  filename: string,
  source: string
): boolean {
  if (!hasBrokenSwcUsingHelper(code)) return false;
  if (warnedFiles.has(filename)) return true;
  const cached = nonHookUsingByFile.get(filename);
  const nonHookUsing =
    cached?.source === source
      ? cached.value
      : hasNonHookUsing(source, filename);
  nonHookUsingByFile.set(filename, { source, value: nonHookUsing });
  if (!nonHookUsing) return false;
  warnedFiles.add(filename);
  console.warn(
    `[workflow] ${filename} uses \`using\`. @swc/core has a bug ` +
      '(https://github.com/swc-project/swc/issues/12531): if a cleanup ' +
      'throws while the block is already failing, it throws a ' +
      'ReferenceError (_SuppressedError is not defined) instead of the ' +
      'real errors.'
  );
  return true;
}
