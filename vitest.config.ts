import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["verifier/**/*.test.ts", "verifier/**/*.test.tsx"],
    environment: "node",
    globals: true,
    testTimeout: 30000,
    hookTimeout: 30000,
    // 所有用例共享同一个真实 PostgreSQL 库（stockbridge），文件间必须串行：
    // 并行文件会互相 truncate/seed，判分账失真。
    fileParallelism: false,
    pool: "threads"
  },
  esbuild: {
    target: "es2022"
  }
});
