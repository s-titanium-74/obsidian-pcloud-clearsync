// Timers for the scale fixture only. Never loaded by the plugin.
const { performance } = require("node:perf_hooks");

module.exports = function profile(measure, local, remote, archive) {
  const add = (name, start) => {
    const times = measure.current.times ??= {};
    times[name] = (times[name] ?? 0) + performance.now() - start;
  };
  function time(object, key, name) {
    const original = object[key];
    object[key] = async function (...args) {
      const start = performance.now();
      try { return await original.apply(this, args); }
      finally { add(name, start); }
    };
  }
  time(local, "scan", "localScan");
  time(remote, "scan", "remoteScan");
  time(archive, "snapshot", "snapshot");
  time(archive, "save", "checkpoint");
  time(archive, "readBase", "readBase");
  time(remote, "read", "remoteRead");
  time(remote, "recheck", "recheck");
  time(local, "read", "localRead");
  // Older builds accumulate deltas from individual hints.
  if (archive.differences) {
    const original = archive.differences;
    archive.differences = function (...args) {
      const start = performance.now();
      try { return original.apply(this, args); }
      finally { add("differences", start); }
    };
  }
  return async (name, persist, signal) => {
    const start = performance.now();
    try { await persist(signal); }
    finally { add(name, start); }
  };
};
