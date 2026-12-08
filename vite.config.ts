import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  // 固定绝对 base，避免「/money-where」与「/money-where/」被 iOS 当成不同 Web App 身份。
  base: '/money-where/',
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      includeAssets: ['apple-touch-icon.png', 'icon.svg'],
      manifest: {
        // id/start_url/scope 一律绝对路径，锁定唯一 canonical 身份（v0.13.8）
        id: '/money-where/',
        name: '钱在哪 · LIFEOS',
        short_name: '钱在哪',
        description: '个人资产聚合管理：看清每一笔钱在哪里（纯本地）',
        lang: 'zh-CN',
        start_url: '/money-where/',
        scope: '/money-where/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#f2f2f7',
        theme_color: '#f2f2f7',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,ico,webmanifest}'],
        navigateFallback: 'index.html',
      },
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5303,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4303,
    strictPort: true,
  },
});
