import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["verifier/**/*.test.ts", "verifier/**/*.test.tsx"],
    environment: "node",
    globals: true,
    testTimeout: 20000,
    pool: "threads"
  },
  esbuild: {
    target: "es2022"
  }
});
