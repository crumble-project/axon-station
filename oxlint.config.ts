import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  ...cloudflare,
  rules: {
    ...cloudflare.rules,
    "no-empty": ["error", { allowEmptyCatch: true }],
  },
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "**/*.test.ts"],
});
