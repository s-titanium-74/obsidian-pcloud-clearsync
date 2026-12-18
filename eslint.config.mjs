import { defineConfig, globalIgnores } from "eslint/config";
import obsidian from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores(["dist/**", "node_modules/**", "poc/**", "scripts/**", "test/**", "eslint.config.mjs"]),
  ...obsidian.configs.recommended,
  { files: ["src/**/*.ts"], languageOptions: { parserOptions: { projectService: true } } },
]);
