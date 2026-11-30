import { defineConfig } from '@umijs/max';
import { ROUTES } from '../src/navigation';

export default defineConfig({
  title: 'Lustre 在线冷热分层控制台',
  metas: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
  history: { type: 'hash' },
  publicPath: '/console/',
  hash: true,
  request: {},
  proxy: {
    '/api': {
      target: process.env.RBH_CONSOLE_API_TARGET ?? 'http://127.0.0.1:8080',
      changeOrigin: true,
    },
  },
  routes: ROUTES,
});
