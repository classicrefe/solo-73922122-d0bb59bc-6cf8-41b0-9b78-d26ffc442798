import { defineConfig } from 'vitest/config';

// Vite 配置：开发 / 预览均监听所有网卡，方便容器端口映射。
export default defineConfig({
  server: {
    host: true,
    port: 5173,
  },
  preview: {
    host: true,
    port: 4173,
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
