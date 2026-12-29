import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import cockpitConfig from './cockpit.config.json';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // 插件 UI 与宿主同仓参与构建：plugins/<id>/ui/** 由 src/pluginUi.tsx 的 import.meta.glob 收录，dev server 需允许访问项目根（含 plugins/）
  // 端口取自根级 cockpit.config.json（W12-4 / M40 唯一数据源）
  server: { port: cockpitConfig.devServerPort, strictPort: true, fs: { allow: [path.resolve(__dirname)] } },
});
