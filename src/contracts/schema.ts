// A small runtime validator. A schema is both a check and, through Infer, the TypeScript type of what passes it.
// This folder imports nothing, so a client written in TypeScript can use it as it is.

export type SchemaDesc =
  | { kind: 'string' }
  | { kind: 'number' }
  | { kind: 'boolean' }
  | { kind: 'anything' }
  | { kind: 'flag' }
  | { kind: 'numeric' }
  | { kind: 'looseNumber' }
  | { kind: 'oneOf'; values: readonly (string | number | boolean | null)[] }
  | { kind: 'known'; values: readonly string[]; otherwise: unknown }
  | { kind: 'nullable'; inner: SchemaDesc }
  | { kind: 'optional'; inner: SchemaDesc }
  | { kind: 'maybe'; inner: SchemaDesc }
  | { kind: 'array'; inner: SchemaDesc }
  | { kind: 'object'; fields: Record<string, SchemaDesc>; strict: boolean }
  | { kind: 'union'; options: SchemaDesc[] };

export interface Schema<T> {
  /** Returns the value, or throws a ContractError naming the field that is wrong. */
  check(value: unknown, at: string): T;
  /** Validates the value in place without allocating copies, or throws a ContractError. */
  validate(value: unknown, at: string): void;
  /** Lightweight structural description for machine-readable schema introspection. */
  readonly desc?: SchemaDesc;
  /** Internal: true when check() never transforms or strips fields, so check() can reuse validate(). */
  readonly pure?: boolean;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

/** Says which field broke the contract, never what was in it: values can be names from the library. */
export class ContractError extends Error {
  readonly at: string;
  readonly expected: string;
  constructor(at: string, expected: string) {
    super(`${at || 'The value'} should be ${expected}.`);
    this.name = 'ContractError';
    this.at = at;
    this.expected = expected;
  }
}

type Shape = Record<string, Schema<any>>;
type OptionalKeys<S extends Shape> = { [K in keyof S]: undefined extends Infer<S[K]> ? K : never }[keyof S];
type ObjectOf<S extends Shape> =
  & { [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> }
  & { [K in OptionalKeys<S>]?: Infer<S[K]> };

function joinPath(prefix: string, child: string): string {
  if (!child) return prefix;
  return child.startsWith('[') ? `${prefix}${child}` : `${prefix}.${child}`;
}

function schema<T>(
  check: (value: unknown, at: string) => T,
  desc: SchemaDesc,
  validate?: (value: unknown, at: string) => void,
  pure = false,
): Schema<T> {
  return {
    check,
    validate: validate ?? ((value, at) => { check(value, at); }),
    desc,
    pure,
  };
}

function of<T>(expected: string, test: (value: unknown) => boolean, desc: SchemaDesc): Schema<T> {
  const validate = (value: unknown, at: string) => {
    if (!test(value)) throw new ContractError(at, expected);
  };
  return schema<T>(
    (value, at) => {
      if (!test(value)) throw new ContractError(at, expected);
      return value as T;
    },
    desc,
    validate,
    true,
  );
}

export const string = of<string>('text', (v) => typeof v === 'string', { kind: 'string' });
export const number = of<number>('a number', Number.isFinite, { kind: 'number' });
export const boolean = of<boolean>('true or false', (v) => typeof v === 'boolean', { kind: 'boolean' });

export function oneOf<const T extends string | number | boolean | null>(...values: T[]): Schema<T> {
  return of<T>(values.join(' or '), (v) => values.includes(v as T), { kind: 'oneOf', values });
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  const desc: SchemaDesc = { kind: 'nullable', inner: inner.desc ?? { kind: 'anything' } };
  const validate = (v: unknown, at: string) => {
    if (v !== null) inner.validate(v, at);
  };
  const check = inner.pure
    ? (v: unknown, at: string) => {
        if (v !== null) inner.validate(v, at);
        return v as T | null;
      }
    : (v: unknown, at: string) => (v === null ? null : inner.check(v, at));
  return schema(check, desc, validate, !!inner.pure);
}

export function optional<T>(inner: Schema<T>): Schema<T | undefined> {
  const desc: SchemaDesc = { kind: 'optional', inner: inner.desc ?? { kind: 'anything' } };
  const validate = (v: unknown, at: string) => {
    if (v !== undefined) inner.validate(v, at);
  };
  const check = inner.pure
    ? (v: unknown, at: string) => {
        if (v !== undefined) inner.validate(v, at);
        return v as T | undefined;
      }
    : (v: unknown, at: string) => (v === undefined ? undefined : inner.check(v, at));
  return schema(check, desc, validate, !!inner.pure);
}

export function array<T>(inner: Schema<T>): Schema<T[]> {
  const desc: SchemaDesc = { kind: 'array', inner: inner.desc ?? { kind: 'anything' } };
  const validate = (v: unknown, at: string) => {
    if (!Array.isArray(v)) throw new ContractError(at, 'a list');
    for (let i = 0; i < v.length; i++) {
      try {
        inner.validate(v[i], '');
      } catch (err) {
        if (err instanceof ContractError) {
          throw new ContractError(joinPath(`${at}[${i}]`, err.at), err.expected);
        }
        throw err;
      }
    }
  };
  const check = inner.pure
    ? (v: unknown, at: string) => {
        validate(v, at);
        return v as T[];
      }
    : (v: unknown, at: string) => {
        if (!Array.isArray(v)) throw new ContractError(at, 'a list');
        return v.map((x, i) => inner.check(x, `${at}[${i}]`));
      };
  return schema(check, desc, validate, !!inner.pure);
}

function fields(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ContractError(at, 'an object');
  return value as Record<string, unknown>;
}

function checkFields(entries: [string, Schema<any>][], from: Record<string, unknown>, at: string) {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < entries.length; i++) {
    const [key, inner] = entries[i];
    const checked = inner.check(from[key], at ? `${at}.${key}` : key);
    if (checked !== undefined) out[key] = checked;
  }
  return out;
}

function validateFields(entries: [string, Schema<any>][], from: Record<string, unknown>, at: string) {
  for (let i = 0; i < entries.length; i++) {
    const [key, inner] = entries[i];
    try {
      inner.validate(from[key], '');
    } catch (err) {
      if (err instanceof ContractError) {
        const seg = at ? `${at}.${key}` : key;
        throw new ContractError(joinPath(seg, err.at), err.expected);
      }
      throw err;
    }
  }
}

/** An object with exactly these fields. For what the server sends: a field nobody declared is drift. */
export function object<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  const entries = Object.entries(shape);
  const pure = entries.every(([, inner]) => !!inner.pure);
  const desc: SchemaDesc = {
    kind: 'object',
    fields: Object.fromEntries(entries.map(([k, s]) => [k, s.desc ?? { kind: 'anything' }])),
    strict: true,
  };
  const validate = (v: unknown, at: string) => {
    const from = fields(v, at);
    for (const key in from) {
      if (Object.hasOwn(from, key) && from[key] !== undefined && !Object.hasOwn(shape, key)) {
        throw new ContractError(at ? `${at}.${key}` : key, 'left out');
      }
    }
    validateFields(entries, from, at);
  };
  const check = pure
    ? (v: unknown, at: string) => {
        validate(v, at);
        return v as ObjectOf<S>;
      }
    : (v: unknown, at: string) => {
        const from = fields(v, at);
        for (const key of Object.keys(from)) {
          if (from[key] !== undefined && !Object.hasOwn(shape, key)) throw new ContractError(at ? `${at}.${key}` : key, 'left out');
        }
        return checkFields(entries, from, at) as ObjectOf<S>;
      };
  return schema(check, desc, validate, pure);
}

/** An object with at least these fields. For what a client sends: a newer client may send more, which is dropped. */
export function body<S extends Shape>(shape: S): Schema<ObjectOf<S>> {
  const entries = Object.entries(shape);
  const desc: SchemaDesc = {
    kind: 'object',
    fields: Object.fromEntries(entries.map(([k, s]) => [k, s.desc ?? { kind: 'anything' }])),
    strict: false,
  };
  return schema(
    (v, at) => checkFields(entries, fields(v, at), at) as ObjectOf<S>,
    desc,
    (v, at) => validateFields(entries, fields(v, at), at),
    false,
  );
}

/** The first schema that accepts the value. */
export function union<S extends Schema<any>[]>(...options: S): Schema<Infer<S[number]>> {
  const pure = options.every((o) => !!o.pure);
  const desc: SchemaDesc = { kind: 'union', options: options.map((o) => o.desc ?? { kind: 'anything' }) };
  const validate = (v: unknown, at: string) => {
    let problems: string[] | undefined;
    for (let i = 0; i < options.length; i++) {
      try {
        options[i].validate(v, at);
        return;
      } catch (err) {
        if (!(err instanceof ContractError)) throw err;
        (problems ??= []).push(err.message);
      }
    }
    throw new ContractError(at, `one of several shapes (${(problems ?? []).join(' ')})`);
  };
  const check = pure
    ? (v: unknown, at: string) => {
        validate(v, at);
        return v as Infer<S[number]>;
      }
    : (v: unknown, at: string) => {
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
      };
  return schema(check, desc, validate, pure);
}

// ---- What clients send. Lenient, because these fields always have been: a client that works keeps working. ----

/** A field the client may leave out or send as null. */
export function maybe<T>(inner: Schema<T>): Schema<T | undefined> {
  return schema(
    (v, at) => (v === undefined || v === null ? undefined : inner.check(v, at)),
    { kind: 'maybe', inner: inner.desc ?? { kind: 'anything' } },
    (v, at) => { if (v !== undefined && v !== null) inner.validate(v, at); },
    false,
  );
}

/** Any value, as true or false. */
export const flag = schema<boolean>((v) => !!v, { kind: 'flag' }, () => {}, false);

const readNumber = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

/** A number, or text that reads as one. */
export const numeric = schema<number>(
  (v, at) => {
    const n = readNumber(v);
    if (!Number.isFinite(n)) throw new ContractError(at, 'a number');
    return n;
  },
  { kind: 'numeric' },
  (v, at) => {
    if (!Number.isFinite(readNumber(v))) throw new ContractError(at, 'a number');
  },
  false,
);

/** A number, or text that reads as one. Anything else counts as left out. */
export const looseNumber = schema<number | undefined>(
  (v) => {
    const n = readNumber(v);
    return Number.isFinite(n) ? n : undefined;
  },
  { kind: 'looseNumber' },
  () => {},
  false,
);

/** Any value at all, for a field its own code checks. */
export const anything = schema<unknown>((v) => v, { kind: 'anything' }, () => {}, true);

/** One of these, or `otherwise` when the client sends something else. */
export function known<const T extends string, const D>(values: readonly T[], otherwise: D): Schema<T | D> {
  return schema(
    (v) => (values.includes(v as T) ? (v as T) : otherwise),
    { kind: 'known', values, otherwise },
    () => {},
    false,
  );
}
