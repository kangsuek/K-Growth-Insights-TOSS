import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// ETFWeeklyReport 프론트를 이식하며 '@' 별칭·번들 분리 설정을 가져오고,
// 개발 프록시는 내 K-Growth-Insights 백엔드(:8000)로 연결한다.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
    extensions: ['.js', '.jsx', '.json'],
  },
  server: {
    port: Number(process.env.VITE_PORT) || 5173,
    // Tailscale serve(https://<기기>.<tailnet>.ts.net)로 들어오는 모바일 접속 허용.
    // localhost·127.0.0.1은 Vite가 기본 허용한다.
    allowedHosts: ['.ts.net'],
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://localhost:8000',
        changeOrigin: true,
        secure: false,
        ws: true,
      },
      // 실시간 시세 WebSocket — 페이지와 같은 출처로 받아 백엔드로 넘긴다(services/api.js realtimeWsBase).
      '/ws': {
        target: process.env.VITE_API_TARGET || 'http://localhost:8000',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
          'query-vendor': ['@tanstack/react-query'],
          'chart-vendor': ['recharts'],
        },
      },
    },
    chunkSizeWarningLimit: 600,
    sourcemap: false,
    minify: 'esbuild',
  },
  esbuild: {
    drop: mode === 'production' ? ['console', 'debugger'] : [],
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'],
  },
}))
