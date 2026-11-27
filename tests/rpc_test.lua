local Rpc = dofile("agent/rpc.lua")
local Handles = dofile("agent/handles.lua")
local NULL = setmetatable({}, { __tostring = function() return "null" end })

local out = {}
local env = {
  math = { add = function(a, b) return a + b end, nothing = function() end },
  turtle = {
    slow = function() local ev = coroutine.yield("turtle_response"); return ev, "ok" end,
    boom = function() error("kaboom", 0) end,
  },
  os = { getComputerID = function() return 7 end, shutdown = function() end },
  per = { wrap = function() return { list = function() return { "a" } end, n = 3 } end },
  load = function() end,
}
local rpc = Rpc.new({
  env = env, handles = Handles.new(), null = NULL,
  send = function(m) out[#out + 1] = m end,
  policy = { allow = { "math.*", "turtle.*", "os.getComputerID", "per.*" }, deny = { "turtle.boom" } },
})

local function check(c, m) if not c then error("FAIL: " .. m, 2) end end

rpc:message({ id = 1, method = "math.add", params = { 2, 3 } })
check(out[1].result[1] == 5, "add")
rpc:message({ id = 2, method = "math.nothing", params = {} })
check(#out[2].result == 0, "no results")
rpc:message({ id = 3, method = "os.shutdown", params = {} })
check(out[3].error:find("not allowed"), "shutdown blocked")
rpc:message({ id = 4, method = "load", params = {} })
check(out[4].error:find("not allowed"), "load blocked")
rpc:message({ id = 5, method = "turtle.boom" })
check(out[5].error:find("not allowed"), "deny wins")
rpc:message({ id = 6, method = "os.nope" })
check(out[6].error:find("not allowed"), "unlisted")
rpc:message({ id = 7, method = "math.nope" })
check(out[7].error:find("not found"), "not found")
rpc:message({ id = 8, method = "x..y" })
check(out[8].error:find("Invalid"), "invalid path")

-- blocking call + event resume
rpc:message({ id = 9, method = "turtle.slow" })
check(#out == 8, "still pending")
rpc:event("key", 1)
check(#out == 8, "wrong event ignored")
rpc:event("turtle_response", true)
check(out[9].result[1] == "turtle_response" and out[9].result[2] == "ok", "resumed")

-- handles
rpc:message({ id = 10, method = "per.wrap" })
local h = out[10].result[1]
check(type(h.__h) == "number", "handle returned")
rpc:message({ id = 11, method = "handle.call", params = { h.__h, "list" } })
check(out[11].result[1][1] == "a", "handle call")
rpc:message({ id = 12, method = "handle.release", params = { h.__h } })
rpc:message({ id = 13, method = "handle.call", params = { h.__h, "list" } })
check(out[13].error:find("unknown handle"), "released")

-- null params keep arity
rpc:message({ id = 14, method = "math.add", params = { 1, NULL } })
check(out[14].error ~= nil, "nil arg reaches fn")

-- subscriptions
rpc:message({ type = "subscribe", events = { "redstone" } })
local before = #out
rpc:event("redstone")
check(#out == before + 1 and out[#out].type == "event", "event forwarded")
rpc:event("key", 1)
check(#out == before + 1, "unsubscribed event not forwarded")

rpc:message({ id = 15, method = "rpc.discover" })
check(#out[#out].result[1] > 0, "discover")

rpc:message({ id = 16, method = "program.run", params = { "return 6 * 7", "calc" } })
check(out[#out].result[1] == 42, "program.run sandboxed lua")
print("rpc_test OK")
