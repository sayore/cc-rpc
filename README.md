# cc-rpc (CC Controller)

Generic Lua RPC runtime + Web UI (3D WebGPU/WebGL world + 2D peripheral network) for CC:Tweaked computers and turtles.

```
Web UI / TS SDK ──/control & /api/*──▶ Bun Gateway (SQLite) ◀──/agent (wss)── CC Computer / Turtle
```

## Quick Start
```bash
bun install
bun run build:web
CLIENT_TOKENS="my-admin-token" bun start
```
Open `http://localhost:8787`, enter `my-admin-token` in the top-right token field. For the CLI (`bun run cc ...`), copy `.env.example` to `.env.local` and adjust `CC_URL` / `CC_TOKEN`.

### Pair a CC:Tweaked Computer / Turtle (6-Digit Code)
1. On the computer/turtle (works over `https://` / `wss://` behind any reverse proxy such as Caddy, Nginx, or Traefik):
   ```
   wget run https://YOUR-DOMAIN/agent.lua
   reboot
   ```
2. The computer displays a **6-digit pairing code**.
3. In the Web UI, click **+ Pair 6-Digit Code**, enter the code & device name, and approve.
4. The computer picks up its long-term token once and saves it to `settings` (`rpc.token`). Only the SHA-256 hash is stored on the server.

> Local/private IPs are blocked by CC:Tweaked by default (`$private` rule). Hosting on a public HTTPS domain works out of the box; for LAN IPs, allow the host in `computercraft-server.toml`.

## Type Generation
Regenerate full TypeScript types (`CCAPI`, `CCPeripherals`, `CCEvents`) directly from `https://tweaked.cc/`:
```bash
bun run generate:types
```

## Architecture & Security
- **Lua Agent (`agent/`)**: Coroutine scheduler, strict capability allowlist (`agent/capabilities.lua`), remote handles (`agent/handles.lua`), automatic 6-digit pairing, and live peripheral + wired-modem (`getNamesRemote`) topology snapshots.
- **Gateway (`gateway/`)**: Bun HTTP/WS server with SQLite persistence (`gateway/store.ts`), rate-limited 6-digit pairing (`gateway/pairing.ts`), per-request timeouts, idempotency cache, audit log, emergency kill-all, and auto-recording of `turtle.inspect*` blocks into the 3D world model.
- **Regelwerk Authz (optional)**: `cccontroller.rwk.toml` declares the app domain capabilities (`cccontroller.ui.view`, `cccontroller.device.pair`, `cccontroller.device.control`, `cccontroller.device.admin`); external policy checks are only enabled when `REGELWERK_URL` and `REGELWERK_SERVICE_TOKEN` are configured.
- **Web UI (`web/`)**: Three.js 3D view (WebGPU with automatic WebGL fallback), interactive hover bubbles showing direct & wired-modem peripherals, 2D network cards, position editor, turtle controls, and RPC runner.

## Tests
```bash
bun run build:web && bun run typecheck && bun run test
```

## License

Licensed under the [MIT License](LICENSE).
