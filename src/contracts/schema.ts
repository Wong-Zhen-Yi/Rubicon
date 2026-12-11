// A small runtime validator. A schema is both a check and, through Infer, the TypeScript type of what passes it.
// This folder imports nothing, so a client written in TypeScript can use it as it is.

export interface Schema<T> {
  /** Returns the value, or throws a ContractError naming the field that is wrong. */
  check(value: unknown, at: string): T;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

/** Says which field broke the contract, never what was in it: values can be names from the library. */
export class ContractError extends Error {
  constructor(at: string, expected: string) {
    super(`${at || 'The value'} should be ${expected}.`);
    this.name = 'ContractError';
  }
}

type Shape = Record<string, Schema<any>>;
type OptionalKeys<S extends Shape> = { [K in keyof S]: undefined extends Infer<S[K]> ? K : never }[keyof S];
type ObjectOf<S extends Shape> =
  & { [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> }
  & { [K in OptionalKeys<S>]?: Infer<S[K]> };

function schema<T>(check: (value: unknown, at: string) => T): Schema<T> {
  return { check };
}

function of<T>(expected: string, test: (value: unknown) => boolean): Schema<T> {
  return schema((value, at) => {
    if (!test(value)) throw new ContractError(at, expected);
    return value as T;
  });
}

export const string = of<string>('text', (v) => typeof v === 'string');
export const number = of<number>('a number', Number.isFinite);
export const boolean = of<boolean>('true or false', (v) => typeof v === 'boolean');

export function oneOf<const T extends string | number | boolean | null>(...values: T[]): Schema<T> {
  return of<T>(values.join(' or '), (v) => values.includes(v as T));
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return schema((v, at) => (v === null ? null : inner.check(v, at)));
}

export function optional<T>(inner: Schema<T>): Schema<T | undefined> {
  return schema((v, at) => (v === undefined ? undefined : inner.check(v, at)));
}

export function array<T>(inner: Schema<T>): Schema<T[]> {
  return schema((v, at) => {
    if (!Array.isArray(v)) throw new ContractError(at, 'a list');
    return v.map((x, i) => inner.check(x, `${at}[${i}]`));
  });
}

function fields(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ContractError(at, 'an object');
  return value as Record<string, unknown>;
}

function checkFields(shape: Shape, from: Record<string, unknown>, at: string) {
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(shape)) {
    const checked = inner.check(from[key], at ? `${at}.${key}` : key);
    if (checked !== undefined) out[key] = checked;
  }
  return out;
}

/** An object with exactly these fields. For what the server sends: a field nobody declared is drift. */
export function object<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  return schema((v, at) => {
    const from = fields(v, at);
    for (const key of Object.keys(from)) {
      if (from[key] !== undefined && !Object.hasOwn(shape, key)) throw new ContractError(at ? `${at}.${key}` : key, 'left out');
    }
    return checkFields(shape, from, at) as ObjectOf<S>;
  });
}

/** An object with at least these fields. For what a client sends: a newer client may send more, which is dropped. */
export function body<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  return schema((v, at) => checkFields(shape, fields(v, at), at) as ObjectOf<S>);
}

/** The first schema that accepts the value. */
export function union<S extends Schema<any>[]>(...options: S): Schema<Infer<S[number]>> {
  return schema((v, at) => {
    const problems: string[] = [];
    for (const option of options) {
      try {
        return option.check(v, at);
      } catch (err) {
        if (!(err instanceof ContractError)) throw err;
        problems.push(err.message);
      }
    }
    throw new ContractError(at, `one of several shapes (${problems.join(' ')})`);
  });
}

// ---- What clients send. Lenient, because these fields always have been: a client that works keeps working. ----

/** A field the client may leave out or send as null. */
export function maybe<T>(inner: Schema<T>): Schema<T | undefined> {
  return schema((v, at) => (v === undefined || v === null ? undefined : inner.check(v, at)));
}

/** Any value, as true or false. */
export const flag = schema<boolean>((v) => !!v);

const readNumber = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

/** A number, or text that reads as one. */
export const numeric = schema<number>((v, at) => {
  const n = readNumber(v);
  if (!Number.isFinite(n)) throw new ContractError(at, 'a number');
  return n;
});

/** A number, or text that reads as one. Anything else counts as left out. */
export const looseNumber = schema<number | undefined>((v) => {
  const n = readNumber(v);
  return Number.isFinite(n) ? n : undefined;
});

/** Any value at all, for a field its own code checks. */
export const anything = schema<unknown>((v) => v);

/** One of these, or `otherwise` when the client sends something else. */
export function known<const T extends string, const D>(values: readonly T[], otherwise: D): Schema<T | D> {
  return schema((v) => (values.includes(v as T) ? (v as T) : otherwise));
}
