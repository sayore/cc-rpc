-- Remote handle table: maps numeric ids to Lua values (functions, peripheral
-- wrappers, file handles) that cannot be serialised as JSON.
local Handles = {}
Handles.__index = Handles

function Handles.new()
  return setmetatable({ next_id = 1, items = {} }, Handles)
end

function Handles:add(value)
  local id = self.next_id
  self.next_id = id + 1
  self.items[id] = value
  return id
end

function Handles:get(id) return self.items[id] end
function Handles:release(id) self.items[id] = nil end

return Handles
