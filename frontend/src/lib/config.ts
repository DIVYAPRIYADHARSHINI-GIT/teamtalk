// Where the TeamTalk API lives. Set VITE_API_URL when building; during development it defaults to the
// local API started by "npm run dev".
const fromEnv = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').trim();
const wsFromEnv = ((import.meta.env.VITE_WS_URL as string | undefined) ?? '').trim();

export const API_URL = (fromEnv || (import.meta.env.DEV ? 'http://localhost:4310' : '')).replace(/\/+$/, '');
/** False when the site was built without an API address. The app then explains what is missing. */
export const API_CONFIGURED = API_URL !== '';
// An explicit WebSocket endpoint is optional; the existing same-host derivation is unchanged.
export const WS_URL = wsFromEnv || `${API_URL.replace(/^http/, 'ws')}/ws`;
