# Clean-slate world reset runbook

State after a reset: world data is cleared from the gateway DB (devices, blocks, submaps,
inventories, storage nodes, zones, plantation spots, traffic, orders, tasks, pairings). The gateway
stays live with an empty `default` server. **Nothing in the Minecraft world was touched.**
Take a DB backup first (e.g. `<data-dir>/cccontroller.db.before-reset-<ts>`).

## 1. Fix the GPS constellation first (the thing that broke last time)

GPS is only trustable when *all* hosts are:

- in the **same dimension** as the base (ender modems bridge dimensions, but GPS coordinates are
  per-dimension — mixing them gives stable, impossible fixes such as `y = -88`, below bedrock),
- placed on **non-collinear points**, >=16 blocks apart (one at a different height is ideal),
- in **chunk-loaded** chunks,
- given **exact F3 block coordinates** via `gps host <x> <y> <z>`.

Verify before trusting:

1. `gps locate` a device whose true position you know (the hub). Run it twice — the two calls must
   agree **and** match the known coordinates within ~1 block.
2. If it matches: `POST /api/selfheal/gps-calibrate {"device":"<hub>","tolerance":2}` → `trusted: true`.
3. If it does not match, fix host coordinates/dimension; do not calibrate. A calibrated-but-wrong
   constellation silently corrupts every pose it touches.

Important: the agent can also act as a GPS host using the position the gateway pushes. Before relying
on externally hosted GPS, clear the agent hosts:

```
POST /api/selfheal/gps-hosts-clear
```

Otherwise stale agent-side `rpc.gps_pos` values (persisted in each computer's `/.settings`) answer
with wrong coordinates and poison trilateration.

## 2. Pair and anchor the fleet

1. Pair the hub control computer first, set its real F3 coordinates in the UI (Save Position also
   clears any pose quarantine).
2. Pair the turtles. With a calibrated constellation they anchor themselves from the GPS fix in their
   hello packet; without one, set their coordinates manually from F3 (they are exact; guesses compose
   errors).

## 3. Storage

Designated storage is role based (`wood`, `stone`, `ore`, `fuel`, `farm`, `misc`) — there is no single
hub chest requirement:

- Put a chest next to any turtle, then:
  `POST /api/storage/nodes {"device":"<turtle>","pos":{...approximate...},"role":"wood"}` —
  the turtle walks over, inspects the six sides, and registers the container it actually sees.
- `GET /api/storage` shows nodes + contents; `GET /api/storage/find?item=log` answers "where is it".
- `POST /api/storage/sort {"device":"<sorter>"}` distributes that turtle's inventory into role chests.
- `POST /api/warehouse/build {"crafter":"<crafty turtle>","roles":[...]}` has the crafter craft,
  place and designate a storage row (it needs planks/logs in reach — pull them from a chest in front).
- Turns filling up are released automatically so dump tasks can run; navigate fuel top-ups are capped
  at 3000 so scouts do not burn the colony's coal.

## 4. On-demand crafting

`POST /api/storage/request {"itemId":"minecraft:chest","count":2}` expands the recipe into a
gather -> craft -> deliver DAG on the priority queue (gathers are claimed by capable feller/miner
turtles, crafts by the crafter). Supported recipes live in `gateway/recipes.ts`; raw gather fallbacks
handle logs and stone/ore families.

## 5. Autopilot

`POST /api/autopilot/start {"intervalMs":15000}`. It dispatches per-device jobs fire-and-forget:
mining, forestry, and idle-scout surveys. A failed job only backs off that one device.

## Known traps we hit

- Enders modems are great for range/connectivity, but a GPS host must broadcast **true** coordinates.
- Never calibrate against a device whose stored pose came from an already-broken fix.
- The pose solver and GPS healing will happily agree with each other while both are wrong; always
  sanity-check y (nothing on the surface should read below y=-60).
- If in doubt, stop the autopilot first (`POST /api/autopilot/stop`); it removes most of the churn.
