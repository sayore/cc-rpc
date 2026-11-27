export type Call = (method: string, params: unknown[]) => Promise<unknown[]>;

export function createProxy(call: Call, path: string[] = []): any {
  return new Proxy(() => {}, {
    get(_, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      return createProxy(call, [...path, key]);
    },
    apply(_, __, args) {
      if (!path.length) throw new Error("cannot call root");
      return call(path.join("."), args);
    },
  });
}

/** Wraps `{__h: id}` values returned by the agent into callable remote handles. */
export function decode(call: Call, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => decode(call, x));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.__h === "number") return makeHandle(call, o.__h);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, decode(call, x)]));
  }
  return v;
}

function makeHandle(call: Call, id: number): any {
  return new Proxy(() => {}, {
    get(_, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (key === "$release") return () => call("handle.release", [id]);
      return (...args: unknown[]) => call("handle.call", [id, key, ...args]);
    },
    apply(_, __, args) { return call("handle.call", [id, null, ...args]); },
  });
}
