import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

const rootDir = import.meta.dirname;
const DEV_SERVER_URL = 'http://127.0.0.1:5273';

/**
 * Content Security Policy.
 *
 * The production build only allows resources from the app itself. The dev
 * server needs inline scripts for the React fast refresh preamble and a
 * websocket connection for hot module replacement.
 */
function contentSecurityPolicy(isDev: boolean): Plugin {
  const scriptSrc = isDev ? "'self' 'unsafe-inline' 'unsafe-eval'" : "'self'";
  const connectSrc = isDev ? `'self' ${DEV_SERVER_URL} ws://127.0.0.1:5273` : "'self'";
  const policy = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  return {
    name: 'app-content-security-policy',
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
            injectTo: 'head-prepend',
          },
        ],
      };
    },
  };
}

export default defineConfig(({ command }) => ({
  root: resolve(rootDir, 'src/renderer'),
  base: './',
  plugins: [react(), contentSecurityPolicy(command === 'serve')],
  server: {
    host: '127.0.0.1',
    port: 5273,
    strictPort: true,
  },
  build: {
    outDir: resolve(rootDir, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome128',
    sourcemap: false,
  },
}));
