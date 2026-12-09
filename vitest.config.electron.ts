import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "@shared": path.resolve(__dirname, "shared"),
    },
  },
  test: {
    include: ["electron/src/**/*.test.ts", "src/**/*.test.{ts,tsx}", "shared/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    setupFiles: ["./src/test-setup.ts"],
  },
});
