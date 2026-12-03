// Loaded into the API process during the browser tests (node --import). It makes sure that process can
// only talk to this computer: any attempt to look up or connect to another host is refused and written
// to the log as "[guard] blocked ...", which the test run then reports as a failure.
import dnsPromises from 'node:dns/promises';
import net from 'node:net';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
const isLocal = (host) =>
  LOCAL.has(
    String(host ?? 'localhost')
      .toLowerCase()
      .replace(/^\[|\]$/g, ''),
  );
const report = (what, host) => console.log(`[guard] blocked ${what} to ${host}`);

const realLookup = dnsPromises.lookup;
dnsPromises.lookup = function lookup(hostname, ...rest) {
  if (isLocal(hostname)) return realLookup.call(this, hostname, ...rest);
  report('a name lookup', hostname);
  return Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }));
};

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const first = args[0];
  // net.connect() hands over its arguments already tidied up, as [options, callback].
  const options = Array.isArray(first) ? first[0] : first !== null && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (options?.path || isLocal(options?.host)) return realConnect.apply(this, args);
  report('a connection', options?.host);
  process.nextTick(() => this.destroy(Object.assign(new Error(`connect EHOSTUNREACH ${options?.host} (blocked by the test guard)`), { code: 'EHOSTUNREACH' })));
  return this;
};

console.log('[guard] this process can only reach this computer');
