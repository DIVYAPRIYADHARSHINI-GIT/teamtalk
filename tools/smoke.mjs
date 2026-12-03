// Health check of a running TeamTalk API (local or deployed). It posts nothing and changes no workspace
// data; it only signs in, reads, and signs out again.
//
//   node tools/smoke.mjs http://localhost:4310
//   node tools/smoke.mjs https://<your-api-host> --origin https://<your-web-app>
//
// Signs in with the first demo member login from /api/config, or with SMOKE_EMAIL and SMOKE_PASSWORD.
const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith('--')) ?? 'http://localhost:4310').replace(/\/+$/, '');
const originAt = args.indexOf('--origin');
const origin = originAt >= 0 ? args[originAt + 1] : null;

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}

async function call(method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (origin) headers.origin = origin;
  const started = Date.now();
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get('content-type') ?? '';
  const data = res.status === 204 ? null : type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers, ms: Date.now() - started };
}

function socketCheck(token) {
  return new Promise((resolve) => {
    const started = Date.now();
    const result = { ready: false, pong: false, online: 0, ms: 0, error: '' };
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
    const done = () => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      result.error = 'timed out after 15 s';
      done();
    }, 15_000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ t: 'auth', token })));
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.t === 'ready') {
        result.ready = true;
        result.online = msg.online.length;
        result.ms = Date.now() - started;
        ws.send(JSON.stringify({ t: 'ping' }));
      }
      if (msg.t === 'pong') {
        result.pong = true;
        done();
      }
    });
    ws.addEventListener('error', () => {
      result.error ||= 'connection failed';
      done();
    });
    ws.addEventListener('close', (event) => {
      if (!result.pong) result.error ||= `closed with code ${event.code}`;
      done();
    });
  });
}

console.log(`Checking ${base}${origin ? ` as the web app at ${origin}` : ''}\n`);
try {
  const health = await call('GET', '/health');
  check('health check answers and the database is reachable', health.status === 200 && health.data?.ok === true && health.data?.db === 'ok', `${health.ms} ms, version ${health.data?.version ?? '?'}`);

  const config = await call('GET', '/api/config');
  check('public settings load', config.status === 200 && typeof config.data?.workspace?.name === 'string', `workspace "${config.data?.workspace?.name}", demo mode ${config.data?.workspace?.demoMode ? 'on' : 'off'}`);

  if (origin) {
    check('the web app origin is allowed (CORS)', config.headers.get('access-control-allow-origin') === origin, `allow-origin: ${config.headers.get('access-control-allow-origin') ?? 'none'}`);
    const other = await fetch(`${base}/api/config`, { headers: { origin: 'https://not-the-web-app.example' } });
    check('other origins are refused (CORS)', other.headers.get('access-control-allow-origin') === null);
  }

  const demo = (config.data?.demoLogins ?? []).find((d) => d.role === 'member');
  const email = process.env.SMOKE_EMAIL ?? demo?.email;
  const password = process.env.SMOKE_PASSWORD ?? demo?.password;
  if (!email || !password) {
    check('sign in', false, 'no demo login available; set SMOKE_EMAIL and SMOKE_PASSWORD');
  } else {
    const login = await call('POST', '/api/auth/login', null, { email, password });
    const token = login.data?.token;
    if (check('sign in', login.status === 200 && typeof token === 'string', `${login.ms} ms`)) {
      const boot = await call('GET', '/api/bootstrap', token);
      const channels = boot.data?.channels ?? [];
      const names = channels.filter((c) => c.name).map((c) => c.name);
      check('first page load (bootstrap)', boot.status === 200 && channels.length > 0, `${boot.ms} ms, ${boot.data?.users?.length ?? 0} people, ${channels.length} conversations`);
      check('default channels exist', ['general', 'announcements'].every((n) => names.includes(n)), names.join(', '));

      const socket = await socketCheck(token);
      check('WebSocket connects, signs in and answers', socket.ready && socket.pong, socket.error || `${socket.ms} ms, ${socket.online} online`);

      const general = channels.find((c) => c.name === 'general');
      if (general) {
        const history = await call('GET', `/api/channels/${general.id}/messages?limit=20`, token);
        check('message history loads', history.status === 200 && Array.isArray(history.data?.messages), `${history.ms} ms, ${history.data?.messages?.length ?? 0} messages`);
        const files = await call('GET', `/api/channels/${general.id}/files?limit=1`, token);
        const file = files.data?.files?.[0];
        if (file) {
          const got = await call('GET', `/api/files/${file.id}?token=${encodeURIComponent(boot.data.fileToken.token)}`);
          check('a shared file downloads with its link token', got.status === 200 && got.data?.length === file.size, `${file.name}, ${file.size} bytes`);
        }
      }
      const found = await call('GET', '/api/search?q=welcome&limit=5', token);
      check('search answers', found.status === 200 && typeof found.data?.total === 'number', `${found.ms} ms, ${found.data?.total ?? 0} results`);

      const out = await call('POST', '/api/auth/logout', token);
      const after = await call('GET', '/api/auth/me', token);
      check('sign out ends the session', out.status === 204 && after.status === 401);
    }
  }
} catch (err) {
  check('the server can be reached', false, String(err?.cause?.code ?? err?.message ?? err));
}

console.log(`\n${failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`}`);
process.exit(failed === 0 ? 0 : 1);
