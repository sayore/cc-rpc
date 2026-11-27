-- cc-rpc agent with 6-digit pairing and peripheral/wired-modem topology snapshots.
-- Configure with:
--   set rpc.url wss://your-domain/agent
--   set rpc.pair_url https://your-domain
--   (rpc.token is obtained automatically via 6-digit pairing if unset)
local Rpc = dofile("/cc-rpc/rpc.lua")
local Handles = dofile("/cc-rpc/handles.lua")
local policy = dofile("/cc-rpc/capabilities.lua")

local URL = settings.get("rpc.url")
local PAIR_URL = settings.get("rpc.pair_url")
assert(URL, "set rpc.url")

local function kind()
  if turtle then return "turtle" end
  if pocket then return "pocket" end
  return "computer"
end

local function auto_enroll(ticket)
  assert(PAIR_URL, "set rpc.pair_url")
  local headers = { ["Content-Type"] = "application/json" }
  local body = textutils.serializeJSON({
    ticket = ticket,
    kind = kind(),
    computerId = os.getComputerID(),
    label = os.getComputerLabel(),
    version = _HOST,
  })
  local res, err = http.post(PAIR_URL .. "/pair/auto-enroll", body, headers)
  if not res then error("auto-enroll failed: " .. tostring(err), 0) end
  local data = textutils.unserializeJSON(res.readAll())
  res.close()
  assert(type(data) == "table" and data.token, "invalid enroll response")
  settings.set("rpc.token", data.token)
  settings.unset("rpc.enroll")
  if data.name and not os.getComputerLabel() then
    os.setComputerLabel(data.name)
  end
  settings.save()
  print("Auto-enrolled as: " .. tostring(data.name))
  return data.token
end

local function pair_device()
  assert(PAIR_URL, "set rpc.pair_url or rpc.token")
  local headers = { ["Content-Type"] = "application/json" }
  local body = textutils.serializeJSON({
    kind = kind(),
    computerId = os.getComputerID(),
    label = os.getComputerLabel(),
    version = _HOST,
  })
  local res, err = http.post(PAIR_URL .. "/pair/start", body, headers)
  if not res then error("pair/start failed: " .. tostring(err), 0) end
  local data = textutils.unserializeJSON(res.readAll())
  res.close()
  assert(type(data) == "table" and data.code and data.pollSecret, "invalid pair response")

  term.clear()
  term.setCursorPos(1, 1)
  print("=== CC-RPC PAIRING ===")
  print("")
  print("Enter this 6-digit code in the Web UI:")
  print("")
  print("    [ " .. tostring(data.code) .. " ]")
  print("")
  print("Waiting for approval...")

  local pollBody = textutils.serializeJSON({ code = data.code, pollSecret = data.pollSecret })
  while true do
    sleep(2)
    local pres = http.post(PAIR_URL .. "/pair/poll", pollBody, headers)
    if pres then
      local pdata = textutils.unserializeJSON(pres.readAll())
      pres.close()
      if type(pdata) == "table" and pdata.status == "approved" and pdata.token then
        settings.set("rpc.token", pdata.token)
        if pdata.name and not os.getComputerLabel() then
          os.setComputerLabel(pdata.name)
        end
        settings.save()
        print("Paired as: " .. tostring(pdata.name))
        return pdata.token
      elseif type(pdata) == "table" and (pdata.status == "expired" or pdata.status == "claimed") then
        error("pairing expired, retrying...", 0)
      end
    end
  end
end

local function collect_topology()
  local attached, remote, seenRemote = {}, {}, {}
  if not peripheral then return { attached = attached, remote = remote } end
  local sides = { "top", "bottom", "left", "right", "front", "back" }
  for _, side in ipairs(sides) do
    if peripheral.isPresent(side) then
      local types = { peripheral.getType(side) }
      local methods = peripheral.getMethods(side) or {}
      attached[#attached + 1] = { name = side, side = side, types = types, methods = methods }
      for _, t in ipairs(types) do
        if t == "modem" then
          local ok, names = pcall(peripheral.call, side, "getNamesRemote")
          if ok and type(names) == "table" then
            for _, rname in ipairs(names) do
              if not seenRemote[rname] then
                seenRemote[rname] = true
                local rtypes = { peripheral.getType(rname) }
                local rmethods = peripheral.getMethods(rname) or {}
                remote[#remote + 1] = { name = rname, viaModem = side, types = rtypes, methods = rmethods }
              end
            end
          end
        end
      end
    end
  end
  return { attached = attached, remote = remote }
end

local function read_turtle_inventory()
  if not turtle then return nil end
  local slots = {}
  for s = 1, 16 do
    local d = turtle.getItemDetail(s)
    if d then
      slots[#slots + 1] = { slot = s, name = d.name, count = d.count, nbt = d.nbt }
    end
  end
  return { ownerKind = "turtle", size = 16, slots = slots }
end

local function read_peripheral_inventory(name)
  local okList, list = pcall(peripheral.call, name, "list")
  if not okList or type(list) ~= "table" then return nil end
  local okSize, size = pcall(peripheral.call, name, "size")
  local slots = {}
  for slot, item in pairs(list) do
    if type(item) == "table" and item.name then
      slots[#slots + 1] = { slot = tonumber(slot) or 0, name = item.name, count = item.count or 1, nbt = item.nbt }
    end
  end
  table.sort(slots, function(a, b) return a.slot < b.slot end)
  return { name = name, size = type(size) == "number" and size or #slots, slots = slots }
end

local function send_inventories(ws)
  local items = {}
  local selfInv = read_turtle_inventory()
  if selfInv then items[#items + 1] = selfInv end
  if peripheral then
    for _, name in ipairs(peripheral.getNames()) do
      local methods = peripheral.getMethods(name) or {}
      for _, m in ipairs(methods) do
        if m == "list" then
          local inv = read_peripheral_inventory(name)
          if inv then items[#items + 1] = { ownerKind = "peripheral", name = inv.name, size = inv.size, slots = inv.slots } end
          break
        end
      end
    end
  end
  pcall(ws.send, textutils.serializeJSON({ type = "inventories", items = items }))
end

local function send_topology(ws)
  local topo = collect_topology()
  pcall(ws.send, textutils.serializeJSON({
    type = "topology",
    attached = topo.attached,
    remote = topo.remote,
  }))
  send_inventories(ws)
end

local AGENT_VERSION = settings.get("rpc.agent_version") or "unknown"

local GPS_CHANNEL = 65534

local function find_wireless_modem()
  if not peripheral then return nil end
  for _, side in ipairs({ "top", "bottom", "left", "right", "front", "back" }) do
    if peripheral.isPresent(side) and peripheral.getType(side) == "modem" then
      local ok, isWireless = pcall(peripheral.call, side, "isWireless")
      if ok and isWireless == true then return side end
    end
  end
  return nil
end

local function run(ws)
  local rpc = Rpc.new({
    env = _G, policy = policy, handles = Handles.new(), null = textutils.json_null,
    send = function(msg) ws.send(textutils.serializeJSON(msg)) end,
  })
  local pos = nil
  if gps then
    local x, y, z = gps.locate(1)
    if x then pos = { x = x, y = y, z = z } end
  end
  local fuel = turtle and turtle.getFuelLevel() or nil
  local fuelLimit = turtle and turtle.getFuelLimit() or nil
  ws.send(textutils.serializeJSON({
    type = "hello",
    computerId = os.getComputerID(),
    label = os.getComputerLabel(),
    kind = kind(),
    version = _HOST,
    agentVersion = AGENT_VERSION,
    pos = pos,
    fuel = type(fuel) == "number" and fuel or nil,
    fuelLimit = type(fuelLimit) == "number" and fuelLimit or nil,
  }))
  send_topology(ws)

  -- On-device GPS host: once the gateway tells us our position we broadcast it on the wireless
  -- modem so any other modem-equipped turtle can `gps.locate()` an exact fix (no map needed).
  local gpsSide = nil
  local gpsPos = nil
  local function start_gps_host(p)
    gpsPos = p
    gpsSide = gpsSide or find_wireless_modem()
    if gpsSide then pcall(peripheral.call, gpsSide, "open", GPS_CHANNEL) end
  end
  do
    local saved = settings.get("rpc.gps_pos")
    local x, y, z = saved and saved:match("^(-?%d+),(-?%d+),(-?%d+)$")
    if x then start_gps_host({ x = tonumber(x), y = tonumber(y), z = tonumber(z) }) end
  end

  while true do
    local ev = table.pack(os.pullEventRaw())
    if ev[1] == "terminate" then ws.close() return "terminate" end
    if ev[1] == "websocket_closed" and ev[2] == URL then return "closed" end
    if ev[1] == "websocket_message" and ev[2] == URL then
      local ok, msg = pcall(textutils.unserializeJSON, ev[3], { parse_null = true })
      if ok and type(msg) == "table" and msg.type == "ota_update" and type(msg.url) == "string" then
        print("OTA updating cc-rpc agent...")
        local res = http.get(msg.url)
        if res then
          local code = res.readAll()
          res.close()
          local fn = load(code, "@ota_installer", "t", _G)
          if fn then
            local installed, err = pcall(fn)
            if installed then
              ws.close()
              os.reboot()
            else
              printError("Agent installation failed: " .. tostring(err))
            end
          end
        end
      elseif ok and type(msg) == "table" and msg.type == "pose" then
        if type(msg.pos) == "table" then
          local p = msg.pos
          local key = tostring(p.x) .. "," .. tostring(p.y) .. "," .. tostring(p.z)
          if settings.get("rpc.gps_pos") ~= key then
            -- Only touch flash when the position actually changed.
            settings.set("rpc.gps_pos", key)
            settings.save()
          end
          start_gps_host(p)
        else
          -- Gateway does not trust our coordinates (local frame): stop hosting a bogus position.
          if settings.get("rpc.gps_pos") ~= nil then
            settings.unset("rpc.gps_pos")
            settings.save()
          end
          gpsPos = nil
          if gpsSide then pcall(peripheral.call, gpsSide, "close", GPS_CHANNEL) end
        end
      elseif ok then
        rpc:message(msg)
      end
    else
      if ev[1] == "peripheral" or ev[1] == "peripheral_detach" then
        send_topology(ws)
      elseif ev[1] == "turtle_inventory" then
        send_inventories(ws)
      elseif ev[1] == "modem_message" and gpsSide and ev[2] == gpsSide and ev[3] == GPS_CHANNEL and ev[5] == "PING" and gpsPos then
        -- CC:Tweaked's locator expects a 3-number table { x, y, z } on channel 65534.
        pcall(peripheral.call, gpsSide, "transmit", ev[4], GPS_CHANNEL, { gpsPos.x, gpsPos.y, gpsPos.z })
      end
      rpc:event(table.unpack(ev, 1, ev.n))
    end
  end
end

local backoff = 1
while true do
  local token = settings.get("rpc.token")
  if not token then
    local enroll = settings.get("rpc.enroll")
    if enroll then
      local ok, res = pcall(auto_enroll, enroll)
      if ok then token = res else printError(res) sleep(3) end
    else
      local ok, res = pcall(pair_device)
      if ok then token = res else printError(res) sleep(3) end
    end
  end
  if token then
    local ws, err = http.websocket(URL, { Authorization = "Bearer " .. token })
    if ws then
      backoff = 1
      local ok, reason = pcall(run, ws)
      pcall(ws.close)
      if ok and reason == "terminate" then return end
      if not ok then printError(reason) end
    else
      printError("connect failed: " .. tostring(err))
    end
    sleep(backoff)
    backoff = math.min(backoff * 2, 30)
  end
end
