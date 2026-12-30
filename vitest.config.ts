import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["verifier/**/*.test.ts", "verifier/**/*.test.tsx"],
    environment: "node",
    globals: true,
    // 真 PostgreSQL 的 1800 行对账/收尾在共享实例繁忙时可能超过 30 秒；
    // 超时只放宽等待，不改变任何断言与判分口径。
    testTimeout: 120000,
    hookTimeout: 120000,
    // 所有用例共享同一个真实 PostgreSQL 库（stockbridge），文件间必须串行：
    // 并行文件会互相 truncate/seed，判分账失真。
    fileParallelism: false,
    pool: "threads"
  },
  esbuild: {
    target: "es2022"
  }
});
