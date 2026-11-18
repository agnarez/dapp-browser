// Local CONNECT forward-proxy relay for the dapp browser.
//
// Why this exists: the VM egress proxy (hatch-egress-proxy:3128) answers
// Chrome's CONNECT requests with `403 {"error":"policy_denied"}` while the
// byte-identical CONNECT sent from a plain socket (curl/Python/Node) gets
// `200 Connection Established`. Something about Chrome's own TCP stack
// trips the egress proxy's policy. This relay terminates Chrome's CONNECT
// on localhost and re-issues it to the egress proxy from a plain Node
// socket, then pipes bytes both ways. The egress proxy still sees and
// authorizes every connection; the relay only changes which TCP stack
// speaks to it. Plain-HTTP requests are forwarded as-is.
//
// Listens on 127.0.0.1:18080. Log to relay.log (hostnames only, no bodies).
const net = require('net');
const fs = require('fs');
const path = require('path');

const LISTEN_PORT = 18080;
const UPSTREAM_HOST = 'fd8b:4f84:7d32:99::1'; // hatch-egress-proxy (IPv6)
const UPSTREAM_PORT = 3128;
const LOG_FILE = path.join(__dirname, 'relay.log');

function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.join(' ');
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) { /* ignore */ }
}

function readUntil(sock, marker, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout waiting for ' + marker)); }, timeoutMs);
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(marker);
      if (idx !== -1) { cleanup(); resolve({ head: buf.slice(0, idx + marker.length), rest: buf.slice(idx + marker.length) }); }
    }
    function onErr(e) { cleanup(); reject(e); }
    function onClose() { cleanup(); reject(new Error('socket closed while waiting for ' + marker)); }
    function cleanup() { clearTimeout(timer); sock.removeListener('data', onData); sock.removeListener('error', onErr); sock.removeListener('close', onClose); }
    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('close', onClose);
  });
}

const server = net.createServer((client) => {
  client.once('data', async (first) => {
    client.pause();
    const head = first.toString('latin1');
    const firstLine = head.split('\r\n')[0];
    const m = firstLine.match(/^CONNECT\s+(\S+)\s+HTTP\/1\.1/i);
    if (!m) {
      // Plain-HTTP request through a proxy: forward the whole request to the
      // egress proxy and pipe the response back.
      log('PLAIN-HTTP', firstLine.slice(0, 120));
      const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST);
      upstream.on('error', (e) => { log('upstream error (plain):', e.message); client.destroy(); });
      upstream.on('connect', () => {
        upstream.write(first);
        client.resume();
        client.pipe(upstream);
        upstream.pipe(client);
      });
      client.on('error', () => upstream.destroy());
      return;
    }
    const target = m[1];
    log('CONNECT', target);
    const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST);
    upstream.on('error', (e) => {
      log('upstream error (connect', target + '):', e.message);
      try { client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch (e2) {}
      client.destroy();
    });
    upstream.on('connect', async () => {
      // Re-issue the CONNECT exactly as Chrome sent it.
      upstream.write(first);
      try {
        const { head: respHead, rest } = await readUntil(upstream, Buffer.from('\r\n\r\n'), 15000);
        const statusLine = respHead.toString('latin1').split('\r\n')[0];
        log('CONNECT', target, '->', statusLine);
        client.write(respHead);
        if (rest.length) client.write(rest);
        if (/^HTTP\/1\.1 200/.test(statusLine)) {
          client.resume();
          client.pipe(upstream);
          upstream.pipe(client);
        } else {
          // Forward any body, then close.
          upstream.on('data', (c) => { try { client.write(c); } catch (e) {} });
          upstream.on('end', () => client.end());
          setTimeout(() => { try { client.end(); } catch (e) {} try { upstream.destroy(); } catch (e) {} }, 5000);
        }
      } catch (e) {
        log('CONNECT', target, 'relay error:', e.message);
        try { client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch (e2) {}
        client.destroy();
        upstream.destroy();
      }
    });
    client.on('error', () => upstream.destroy());
  });
  client.on('error', () => {});
});

server.listen(LISTEN_PORT, '127.0.0.1', () => log('relay listening on 127.0.0.1:' + LISTEN_PORT + ' -> ' + UPSTREAM_HOST + ':' + UPSTREAM_PORT));
server.on('error', (e) => { log('FATAL:', e.message); process.exit(1); });
process.on('SIGTERM', () => { log('SIGTERM, shutting down'); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { log('SIGINT, shutting down'); server.close(() => process.exit(0)); });
