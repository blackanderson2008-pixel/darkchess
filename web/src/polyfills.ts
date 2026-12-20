/**
 * Legacy WebView (Android 8.1 / Chrome 69) compatibility polyfills.
 * Must be imported before any networking code.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
function define(proto: any, name: string, fn: unknown): void {
  if (!proto[name]) {
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true });
  }
}

function at(this: ArrayLike<unknown>, n: number): unknown {
  const len = this.length >>> 0;
  let k = Math.trunc(n) || 0;
  if (k < 0) k += len;
  return k < 0 || k >= len ? undefined : this[k];
}

define(Array.prototype, 'at', at);
define(String.prototype, 'at', function (this: string, n: number) {
  const len = this.length;
  let k = Math.trunc(n) || 0;
  if (k < 0) k += len;
  return k < 0 || k >= len ? undefined : this.charAt(k);
});
for (const T of [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
]) {
  define(T.prototype, 'at', at);
}

define(String.prototype, 'replaceAll', function (this: string, search: string | RegExp, rep: string) {
  if (search instanceof RegExp) {
    return this.replace(new RegExp(search.source, search.flags.includes('g') ? search.flags : search.flags + 'g'), rep);
  }
  return this.split(search).join(rep);
});

if (!(Object as any).hasOwn) {
  (Object as any).hasOwn = (o: object, k: PropertyKey) => Object.prototype.hasOwnProperty.call(o, k);
}
if (!(Object as any).fromEntries) {
  (Object as any).fromEntries = (it: Iterable<[PropertyKey, unknown]>) => {
    const o: Record<PropertyKey, unknown> = {};
    for (const [k, v] of it) o[k as string] = v;
    return o;
  };
}
define(Array.prototype, 'flat', function (this: unknown[], d = 1): unknown[] {
  const walk = (a: unknown[], depth: number): unknown[] =>
    a.reduce<unknown[]>(
      (acc, v) => (Array.isArray(v) && depth > 0 ? acc.concat(walk(v, depth - 1)) : acc.concat([v])),
      []
    );
  return walk(this, d);
});
define(Array.prototype, 'flatMap', function (this: unknown[], fn: (v: unknown, i: number, a: unknown[]) => unknown) {
  return this.map(fn).reduce<unknown[]>((acc, v) => acc.concat(v as unknown[]), []);
});

if (typeof (globalThis as any).AbortController === 'undefined') {
  class SimpleSignal {
    aborted = false;
    private l: Array<() => void> = [];
    addEventListener(_: string, f: () => void) {
      this.l.push(f);
    }
    removeEventListener(_: string, f: () => void) {
      this.l = this.l.filter((x) => x !== f);
    }
    fire() {
      this.aborted = true;
      this.l.forEach((f) => f());
    }
  }
  (globalThis as any).AbortController = class {
    signal = new SimpleSignal();
    abort() {
      this.signal.fire();
    }
  };
}

export {};
