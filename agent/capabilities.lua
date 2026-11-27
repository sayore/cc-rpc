-- Capability policy: only paths matched by `allow` (and not by `deny`) are callable.
-- Patterns: exact path ("os.getComputerID"), namespace ("turtle.*") or "*".
return {
  allow = {
    "turtle.*",
    "redstone.*",
    "rs.*",
    "peripheral.*",
    "os.getComputerID", "os.getComputerLabel", "os.setComputerLabel",
    "os.clock", "os.epoch", "os.day", "os.time",
    "fs.list", "fs.exists", "fs.isDir", "fs.getSize", "fs.getDir", "fs.getName",
    "fs.combine", "fs.getFreeSpace", "fs.getCapacity",
    "fs.open", -- returns a handle; mode "w"/"a" allows writing, tighten if needed
    "textutils.*",
    "term.*",
    "gps.locate",
    "commands.*",
  },
  deny = {
    "peripheral.find", -- takes a Lua function filter, not serialisable
  },
}
