import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

const folder = process.env.PCLOUD_APP_FOLDER_NAME ?? "";
if (folder && (folder.trim() !== folder || /[\\/]/.test(folder) || /^(\.|\.\.)$/.test(folder) ||
    Array.from(folder).some(c => c.charCodeAt(0) < 32))) throw new Error("Invalid app folder name");
const key = process.env.PCLOUD_APP_KEY ?? "";
if (key && !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Error("Invalid public app key");
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2021",
  define: { PCLOUD_APP_FOLDER_NAME: JSON.stringify(folder), PCLOUD_APP_KEY: JSON.stringify(key) },
  // The desktop runtime supplies fs only after the platform check.
  external: ["obsidian", "fs"],
});
await copyFile("manifest.json", "dist/manifest.json");
await copyFile("styles.css", "dist/styles.css");
