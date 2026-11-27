type Pending = { resolve: (v: unknown[]) => void; reject: (e: Error) => void };

export class Transport {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<(...a: unknown[]) => void>>(); // key: device\0event

  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (e) => this.onMessage(JSON.parse(String(e.data))));
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("connection closed"));
      this.pending.clear();
    });
  }

  static open(url: string, token: string): Promise<Transport> {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      u.searchParams.set("token", token);
      const ws = new WebSocket(u);
      ws.addEventListener("open", () => resolve(new Transport(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error("connect failed")), { once: true });
    });
  }

  private onMessage(msg: any) {
    if (msg.type === "event") {
      for (const key of [`${msg.device}\0${msg.name}`, `${msg.device}\0*`])
        for (const fn of this.listeners.get(key) ?? []) fn(...(msg.args ?? []));
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error !== undefined) p.reject(new Error(msg.error));
    else p.resolve(msg.result ?? []);
  }

  call(device: string, method: string, params: unknown[]): Promise<unknown[]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, device, method, params }));
    });
  }

  on(device: string, event: string, fn: (...a: unknown[]) => void) {
    const key = `${device}\0${event}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)!.add(fn);
    this.sync(device);
    return () => { this.listeners.get(key)?.delete(fn); this.sync(device); };
  }

  private sync(device: string) {
    const events = [...this.listeners].filter(([k, s]) => k.startsWith(device + "\0") && s.size)
      .map(([k]) => k.slice(device.length + 1));
    this.ws.send(JSON.stringify({ type: "subscribe", device, events }));
  }

  close() { this.ws.close(); }
}
