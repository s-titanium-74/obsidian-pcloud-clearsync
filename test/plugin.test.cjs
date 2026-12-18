const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const dist = join(__dirname, "../dist");
const source = readFileSync(join(dist, "main.js"), "utf8");

test("the build contains the mobile-compatible production manifest", () => {
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  const packageJson = require("../package.json");
  assert.equal(manifest.id, "pcloud-clearsync");
  assert.equal(manifest.version, packageJson.version);
  assert.equal(manifest.isDesktopOnly, false);
});

test("status command and settings tab are available until the plugin is unloaded", () => {
  const notices = [];
  class Plugin {
    addSettingTab(tab) { this.tab = tab; }
    addCommand(command) { this.command = command; }
  }
  class Notice {
    constructor(message) {
      this.message = message;
      this.hidden = false;
      notices.push(this);
    }
    hide() { this.hidden = true; }
  }
  class PluginSettingTab {
    containerEl = {
      empty() { this.text = ""; },
      createEl(tag, options) {
        assert.equal(tag, "p");
        this.text = options.text;
      },
    };
  }
  const module = { exports: {} };
  runInNewContext(source, {
    module,
    require(name) {
      assert.equal(name, "obsidian");
      return { Plugin, Notice, PluginSettingTab };
    },
    AbortController,
  });

  const plugin = new module.exports.default();
  plugin.onload();
  assert.equal(plugin.command.id, "show-status");
  plugin.tab.display();
  const callback = plugin.command.callback;
  callback();
  assert.equal(notices[0].message, plugin.tab.containerEl.text);
  callback();
  assert.equal(notices[0].hidden, true);
  assert.equal(notices[1].hidden, false);

  plugin.onunload();
  assert.equal(notices[1].hidden, true);
  callback();
  assert.equal(notices.length, 2);

  // A fresh load must work even if a callback from the previous load survives.
  plugin.onload();
  callback();
  assert.equal(notices.length, 2);
  plugin.command.callback();
  assert.equal(notices.length, 3);
  plugin.onunload();
  assert.equal(notices[2].hidden, true);
});
