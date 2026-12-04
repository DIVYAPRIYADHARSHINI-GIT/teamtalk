import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Adds a Content-Security-Policy to the built page. The browser may then only talk to this site and to
 * the TeamTalk API named in VITE_API_URL, and cannot run inline scripts. Not applied by the dev server,
 * which needs inline scripts for hot reloading.
 */
export function contentSecurityPolicy(apiUrl: string, wsUrl = ''): Plugin {
  return {
    name: 'teamtalk-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const api = apiUrl.replace(/\/+$/, '');
      const socket = wsUrl.trim() || api.replace(/^http/, 'ws');
      const policy = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self'",
        // Uploaded pictures come from the API; link-preview pictures come from other https sites.
        `img-src 'self' data: blob: https: ${api}`,
        `connect-src 'self' ${api} ${socket}`,
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ');
      return html.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    },
  };
}

// The dev and preview servers listen on this computer only (127.0.0.1), never on the network.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
    plugins: [react(), tailwindcss(), contentSecurityPolicy(env.VITE_API_URL || 'http://localhost:4310', env.VITE_WS_URL)],
    server: { host: '127.0.0.1', port: 5310, strictPort: true },
    preview: { host: '127.0.0.1', port: 5310, strictPort: true },
    build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 900 },
    test: { include: ['tests/**/*.test.ts'], environment: 'node' },
  };
});
