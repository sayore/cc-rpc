/** Converts a Lua-API shape into its remote (async) form. Lua functions return
 *  tuples (multiple return values), so R must already be a tuple. */
export type Remote<T> = T extends (...args: infer A) => infer R
  ? (...args: A) => Promise<R extends unknown[] ? R : [R]>
  : T extends object ? { [K in keyof T]: Remote<T[K]> }
  : T;

export type CCAPI = import("./types.generated").CCAPI;

export interface RemoteHandle {
  [method: string]: (...args: any[]) => Promise<unknown[]>;
}
