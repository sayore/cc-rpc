import { createProxy, decode } from "./proxy";
import { Transport } from "./transport";
import type { CCAPI, Remote } from "./types";

export interface ConnectOptions { url: string; token: string }

export async function connect(device: string, opts: ConnectOptions) {
  const t = await Transport.open(opts.url, opts.token);
  const call = async (method: string, params: unknown[]) =>
    (await t.call(device, method, params)).map((v) => decode(call, v));
  return {
    cc: createProxy(call) as Remote<CCAPI>,
    call,
    on: (event: string, fn: (...a: unknown[]) => void) => t.on(device, event, fn),
    close: () => t.close(),
  };
}

export const ComputerCraft = { connect };
export type { CCAPI, Remote };
