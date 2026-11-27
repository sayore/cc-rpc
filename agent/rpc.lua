-- Generic Lua RPC dispatcher. Transport-agnostic: operates on Lua tables.
-- Every request runs in its own coroutine so blocking CC calls (turtle.forward,
-- sleep, ...) never stall the event loop.
local Rpc = {}
Rpc.__index = Rpc

local function match(pattern, path)
  if pattern == "*" or pattern == path then return true end
  local prefix = pattern:match("^(.*)%.%*$")
  return prefix ~= nil and path:sub(1, #prefix + 1) == prefix .. "."
end

local function valid_path(path)
  for seg in (path .. "."):gmatch("([^.]*)%.") do
    if not seg:match("^[%w_]+$") then return false end
  end
  return true
end

local function resolve(env, path)
  local target = env
  for key in path:gmatch("[^.]+") do
    if type(target) ~= "table" then return nil end
    target = rawget(target, key)
  end
  return target
end

-- opts: env, policy{allow,deny}, send(tbl), null (json null sentinel), handles
function Rpc.new(opts)
  local self = setmetatable({}, Rpc)
  self.env = opts.env or _G
  self.policy = opts.policy
  self.send = opts.send
  self.null = opts.null
  self.handles = opts.handles
  self.tasks = {}
  self.subs = {}
  self.internal = {
    ["rpc.ping"] = function() return "pong" end,
    ["rpc.discover"] = function() return self:discover() end,
    ["handle.release"] = function(id) self.handles:release(id) return true end,
    ["handle.call"] = function(id, name, ...)
      local target = self.handles:get(id)
      if target == nil then error("unknown handle " .. tostring(id), 0) end
      if name == nil then
        if type(target) ~= "function" then error("handle is not callable", 0) end
        return target(...)
      end
      if type(name) ~= "string" then error("method name must be a string", 0) end
      local fn = target[name]
      if type(fn) ~= "function" then error("no such method: " .. name, 0) end
      return fn(...)
    end,
    ["program.run"] = function(code, name)
      if type(code) ~= "string" then error("code must be a string", 0) end
      local sandbox = {
        turtle = self.env.turtle,
        redstone = self.env.redstone,
        rs = self.env.rs,
        peripheral = self.env.peripheral,
        gps = self.env.gps,
        os = self.env.os,
        term = self.env.term,
        colors = self.env.colors,
        colours = self.env.colours,
        textutils = self.env.textutils,
        sleep = self.env.sleep,
        print = self.env.print,
        pairs = pairs, ipairs = ipairs, next = next, tostring = tostring,
        tonumber = tonumber, type = type, math = math, string = string, table = table,
        pcall = pcall, error = error, assert = assert,
      }
      local chunk, err = load(code, "@" .. tostring(name or "program"), "t", sandbox)
      if not chunk then error("compile error: " .. tostring(err), 0) end
      return chunk()
    end,
  }
  return self
end

function Rpc:allowed(path)
  for _, p in ipairs(self.policy.deny or {}) do
    if match(p, path) then return false end
  end
  for _, p in ipairs(self.policy.allow or {}) do
    if match(p, path) then return true end
  end
  return false
end

function Rpc:discover()
  local out = {}
  for ns, api in pairs(self.env) do
    if type(api) == "table" then
      for name, v in pairs(api) do
        if type(v) == "function" and type(ns) == "string" and type(name) == "string"
          and self:allowed(ns .. "." .. name) then
          out[#out + 1] = ns .. "." .. name
        end
      end
    elseif type(api) == "function" and type(ns) == "string" and self:allowed(ns) then
      out[#out + 1] = ns
    end
  end
  table.sort(out)
  return out
end

function Rpc:encode(v, depth)
  depth = depth or 0
  local t = type(v)
  if v == nil then return self.null end
  if t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return self.null end
    return v
  end
  if t == "string" or t == "boolean" then return v end
  if t == "function" or t == "userdata" then return { __h = self.handles:add(v) } end
  if t == "table" then
    if depth > 8 then return tostring(v) end
    for _, x in pairs(v) do
      local xt = type(x)
      if xt == "function" or xt == "userdata" then
        return { __h = self.handles:add(v) }
      end
    end
    local out = {}
    for k, x in pairs(v) do
      local key = k
      if type(k) ~= "string" and type(k) ~= "number" then key = tostring(k) end
      out[key] = self:encode(x, depth + 1)
    end
    return out
  end
  return tostring(v)
end

function Rpc:finish(task, r)
  local msg
  if r[1] then
    local values = {}
    for i = 2, r.n do values[i - 1] = self:encode(r[i]) end
    msg = { id = task.id, result = values }
  else
    msg = { id = task.id, error = tostring(r[2]) }
  end
  local ok, err = pcall(self.send, msg)
  if not ok then
    pcall(self.send, { id = task.id, error = "unserialisable result: " .. tostring(err) })
  end
end

function Rpc:step(task, ...)
  local r = table.pack(coroutine.resume(task.co, ...))
  if coroutine.status(task.co) == "dead" then
    self.tasks[task.co] = nil
    self:finish(task, r)
  else
    task.filter = r[2]
  end
end

function Rpc:request(req)
  local id = req.id
  local function fail(msg) self.send({ id = id, error = msg }) end
  if type(req.method) ~= "string" then return fail("Invalid request: method missing") end
  local fn = self.internal[req.method]
  if not fn then
    if not valid_path(req.method) then return fail("Invalid method path") end
    if not self:allowed(req.method) then return fail("Method not allowed: " .. req.method) end
    fn = resolve(self.env, req.method)
    if type(fn) ~= "function" then return fail("Method not found: " .. req.method) end
  end
  local params = type(req.params) == "table" and req.params or {}
  local n = #params
  local clean = {}
  for i = 1, n do
    local v = params[i]
    if v == self.null then v = nil end
    clean[i] = v
  end
  local task = { id = id, co = coroutine.create(fn) }
  self.tasks[task.co] = task
  self:step(task, table.unpack(clean, 1, n))
end

-- Control messages from the gateway (e.g. event subscription).
function Rpc:control(msg)
  if msg.type == "subscribe" then
    local set = {}
    for _, name in ipairs(msg.events or {}) do set[name] = true end
    self.subs = set
  end
end

function Rpc:message(msg)
  if type(msg) ~= "table" then return end
  if msg.method ~= nil then self:request(msg) else self:control(msg) end
end

-- Feed every raw CC event here.
function Rpc:event(name, ...)
  if type(name) ~= "string" or name:sub(1, 10) == "websocket_" then return end
  for _, task in pairs(self.tasks) do
    if task.filter == nil or task.filter == name then self:step(task, name, ...) end
  end
  if self.subs[name] or self.subs["*"] then
    local args = table.pack(...)
    local enc = {}
    for i = 1, args.n do enc[i] = self:encode(args[i]) end
    pcall(self.send, { type = "event", name = name, args = enc })
  end
end

return Rpc
