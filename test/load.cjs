const {buildSync} = require("esbuild");
const {join} = require("node:path");
// Node timer mocks replace properties on globalThis.
globalThis.window ??= globalThis;
module.exports = function load(name, mocks = {}) {
  const {outputFiles} = buildSync({
    entryPoints: [join(__dirname, "../src", name + ".ts")],
    bundle: true, platform: "browser", format: "cjs", write: false,
    external: ["obsidian", "fs", ...Object.keys(mocks)],
  });
  const mod = {exports:{}};
  new Function("module", "exports", "require", outputFiles[0].text)(
    mod, mod.exports, id => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      throw new Error("Unexpected import " + id);
    }
  );
  return mod.exports;
};
