# Design notes: safe moves & why many GPS hosts make it worse

Captured after the cctest incident (2026-11-26). Both are "sensor integrity" problems, not feature bugs.

---

## 1. Safe moves: the turtle is the source of truth

**Problem.** The gateway commits a pose delta *after* an RPC reply arrives. If the socket breaks between
the action executing on the turtle and the reply reaching the gateway, both sides now disagree:
the turtle has moved, the gateway believes it hasn't (or vice versa). Raw `turtle.forward` RPC calls
with optimistic local state desync the world.

**Protocol (what actually works).**

1. Every pose-affecting request carries a monotonically increasing `seq` per device:
   `{ id, seq, method: "turtle.forward", params: [] }`.
2. The agent executes the action, then **persists the outcome locally before sending the reply**:

   ```lua
   -- agent/rpc.lua, in Rpc:finish(), before self.send(msg)
   if isPoseAction(task.method) then
     Journal.append({ seq = task.seq, method = task.method, ok = r[1], values = encode(r) })
   end
   ```

   The journal lives on the computer's filesystem (`/cc-rpc/journal.json`, a bounded ring buffer of the
   last ~32 entries). It survives ESC pauses, socket loss, reboots — the action result is durable even
   when the network is not.
3. The gateway keeps the **last acknowledged seq** durably (a `devices.acked_seq` column, not memory).
4. On reconnect, the agent reports `journalTail` in `hello`. The gateway reconciles:
   - For every `seq` in `(acked_seq, journalLastSeq]`: the action **did execute** → apply its stored
     outcome to the pose (position/facing) and mark it acked.
   - For a `seq` the gateway dispatched but the journal does **not** contain: the action **never ran** →
     discard it, keep the old pose.
   - Only after that reconciliation may navigation dispatch new actions.
5. Never retry a pose action with the same `seq`. Either the journal proves it did not run (safe to
   resend with a new seq) or it proves the outcome (apply it, move on).

**Return-value semantics (important for the journal).**

- `turtle.forward/back/up/down` return `[ok, reason]`. `ok == false` with a reason
  (`"Movement obstructed"`, `"Out of fuel"`, ...) is a **definitive** "did not execute" — record it as such
  in the journal. It is not the same ambiguity as a lost reply.
- `turtle.turnLeft/Right` return `true` and do not fail; once the call returns, the turn is done.
- The Lua call blocks until the action resolves, so under low TPS the call merely takes longer; there is
  no fire-and-forget movement. The only ambiguity is whether the *reply* reached the gateway, and the
  journal resolves exactly that.
- Ordering caveat: write the journal **before** the reply, but if the computer reboots inside that
  window the action may have executed without a journal entry. On boot the device can verify its own
  pose against inspected blocks (inspect front/down and compare to the mapped surroundings) before the
  gateway trusts it again.

**Consequences.**
- No "uncertain pose" quarantine for lost replies — the journal resolves the uncertainty locally.
- Quarantine remains only for genuine contradictions (a turtle seeing blocks where the map says the
  turtle is), which is a map/drift problem, not a message problem.
- This is also why the pause-safe timeout fix matters (a pause is not a lost action, the turtle simply
  has not executed yet) — but the journal is the general solution and covers disconnects too.

---

## 2. Why GPS gets *worse* with more hosts

This is not intuition; it is visible in CC:Tweaked's `rom/apis/gps.lua`:

- The client keeps **only three fixes** at a time:
  `local insIndex = math.min(3, #tFixes + 1)` and later fixes overwrite slot 3. It calls
  `trilaterate(tFixes[1], tFixes[2], tFixes[3])` for the initial position.
- **Response order is arrival order.** There is no sorting by quality; the triple used is whichever
  three PONGs arrive first. With many hosts the triple varies between calls — the same device can get
  different positions on consecutive `gps.locate()` calls (observed: `(-52,184,1031)` next to
  `(145,595,1199)` with identical hosts).
- `trilaterate` bails out (`nil`) when the three hosts are nearly collinear:
  `|dot(normalize(A→B), normalize(A→C))| > 0.999`. A row of hosts is a bad constellation no matter how
  many you add.
- The 4th+ host only **narrows** the mirror ambiguity:
  `narrow(pos1, pos2, tFixes[3])` compares distances. If the extra hosts are coplanar with the first
  three, the mirror pair remains ambiguous and `gps.locate` returns `nil` ("Ambiguous position").
  Extra hosts cannot repair a bad first triple.
- Each PONG is `<x, y, z>` plus the per-message `distance`. **One host with wrong coordinates poisons
  the whole fix**, and every added host is another chance to inject a wrong coordinate into the first
  three. A small number of well-placed hosts beats a large sloppy network.
- Hosts from another dimension still answer physical ender modems, but their coordinates belong to
  that dimension — cross-dimensional replies are geometrically meaningless here.
- Unloaded chunks simply do not answer, so the responding subset (and therefore the chosen triple)
  changes with the player's position.
- In this codebase the agent also acts as a host using the gateway-pushed pose. When the pose solver
  rewrites a device position, a stale `rpc.gps_pos` persists in the computer's `/.settings` and the
  host keeps answering with the old coordinates (verified by reading `/.settings` over RPC). Hence
  `/api/selfheal/gps-hosts-clear` before trusting manually hosted GPS.

**Practical rule set.**

- 4 hosts, same dimension, exact F3 block coordinates, chunk-loaded, **non-collinear**, spread
  ≥16 blocks, ideally one off the plane of the others for 3D clients.
- Validate before trusting: `gps locate` twice on a device with a known position — the two must agree
  *and* match F3 within ~1 block. Then calibrate (`/api/selfheal/gps-calibrate`).
- Never mix manually hosted and agent hosted GPS without clearing the agents first.
- If the cluster cannot be validated, prefer map/landmark localization for the base area; do not let a
  broken constellation rewrite poses.
