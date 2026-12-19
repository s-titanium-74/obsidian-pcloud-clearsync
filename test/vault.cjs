// Provide a stable file identity and a synchronous process callback over the disk adapter.
module.exports = function vaultApp(adapter, configDir = ".obsidian") {
  const files = new Map();
  return {
    vault: {
      adapter, configDir,
      getFileByPath(path) {
        if (!files.has(path)) files.set(path, { path });
        return files.get(path);
      },
      async process(file, update) {
        const text = update(await adapter.read(file.path));
        await adapter.write(file.path, text);
        return text;
      },
    },
    workspace: { getLeavesOfType: () => [] },
  };
};
