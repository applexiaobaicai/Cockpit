import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // 插件 UI 与宿主同仓参与构建：plugins/<id>/ui/** 由 src/pluginUi.tsx 的 import.meta.glob 收录，dev server 需允许访问项目根（含 plugins/）
  // 端口与 electron/lib/ports.js 的 DEV_SERVER_PORT 保持一致（本批未新增根级配置文件，这里用注释指向唯一数据源）
  server: { port: 5283, strictPort: true, fs: { allow: [path.resolve(__dirname)] } },
});
