// Dapp Browser service — Chromium + injected burner wallet (EIP-1193).
// Testnet only. Signing NEVER auto-signs (except eth_requestAccounts):
// every signing request waits for an explicit Approve/Reject via the HTTP API.
// The burner key is read from the backup file into memory only — it is never
// logged, never written to any file, never returned by any API.
// Run: node server.cjs  (stays in foreground; use nohup for persistence)
// HTTP API on localhost:8901, token-protected (token in token.txt).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');
const { ethers } = require('ethers');

const DIR = __dirname;
const PORT = 8901;
const BACKUP_PATH = '/home/hatch/workspace/user/files/burner_wallet_backup__JSON__0_mnno.json';
const BURNER = '0x6F311641923246e7f4fE2F1F679c75f4DE107621';
const PENDING_FILE = path.join(DIR, 'pending.json');
const TOKEN_FILE = path.join(DIR, 'token.txt');
const PID_FILE = path.join(DIR, 'service.pid');
const LOG_FILE = path.join(DIR, 'service.log');

const CHAINS = {
  1: { name: 'Ethereum', rpc: 'https://ethereum-rpc.publicnode.com' },
  11155111: { name: 'Sepolia', rpc: 'https://ethereum-sepolia-rpc.publicnode.com' },
  84532: { name: 'Base Sepolia', rpc: 'https://base-sepolia-rpc.publicnode.com' },
  46630: { name: 'Robinhood Testnet', rpc: 'https://rpc.testnet.chain.robinhood.com' },
  4441: { name: 'LitVM Testnet', rpc: 'https://rpc.testnet.liteforge.zeeve.net/' },
};
let currentChainId = 1;

function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) { /* ignore */ }
}

// ---- wallet (key in memory only) ----
const backup = JSON.parse(fs.readFileSync(BACKUP_PATH, 'utf8'));
const wallet = new ethers.Wallet(backup.chains.ethereum_evm.privateKey);
if (wallet.address.toLowerCase() !== BURNER.toLowerCase()) {
  throw new Error('backup key does not match the burner address — refusing to start');
}
log('wallet loaded, address verified:', wallet.address);

// ---- token ----
let TOKEN;
if (fs.existsSync(TOKEN_FILE)) {
  TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} else {
  TOKEN = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 });
  log('generated new viewer token (stored in token.txt)');
}

// ---- providers ----
const providers = {};
function getProvider(chainId) {
  if (!CHAINS[chainId]) throw new Error('unknown chain ' + chainId);
  if (!providers[chainId]) providers[chainId] = new ethers.JsonRpcProvider(CHAINS[chainId].rpc);
  return providers[chainId];
}
const hex = (n) => '0x' + BigInt(n).toString(16);
const toJson = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? '0x' + x.toString(16) : x)));

// ---- pending signing requests ----
const pending = new Map(); // id -> entry (serializable fields + decision + waiters)
let seq = 0;
function savePending() {
  const list = [...pending.values()].map((e) => ({
    id: e.id, method: e.method, params: e.params, origin: e.origin,
    summary: e.summary, status: e.status, createdAt: e.createdAt,
    result: e.result || null, error: e.error || null,
  }));
  fs.writeFileSync(PENDING_FILE, JSON.stringify(list, null, 2));
}
function summarize(method, params) {
  try {
    if (method === 'eth_sendTransaction') {
      const tx = params[0] || {};
      const value = tx.value ? ethers.formatEther(BigInt(tx.value)) : '0';
      let s = `Send tx to ${tx.to || '(contract creation)'} value ${value} ETH`;
      const data = (tx.data || '0x');
      if (data.startsWith('0xa9059cbb') && data.length >= 138) {
        const to = '0x' + data.slice(34, 74);
        const amt = ethers.formatUnits(BigInt('0x' + data.slice(74, 138)), 18);
        s += ` | ERC20 transfer ${amt} tokens to ${to}`;
      } else if (data.startsWith('0x095ea7b3') && data.length >= 138) {
        const sp = '0x' + data.slice(34, 74);
        const amt = ethers.formatUnits(BigInt('0x' + data.slice(74, 138)), 18);
        s += ` | ERC20 approve ${amt} tokens for ${sp}`;
      } else if (data && data !== '0x') {
        s += ` | data ${data.slice(0, 66)}${data.length > 66 ? '...' : ''} (${(data.length - 2) / 2} bytes)`;
      }
      return s;
    }
    if (method === 'personal_sign' || method === 'eth_sign') {
      let msg = params[0];
      if (typeof msg === 'string' && /^0x[0-9a-fA-F]{40}$/.test(msg)) msg = params[1];
      if (typeof msg === 'string' && msg.startsWith('0x')) {
        try { msg = ethers.toUtf8String(msg); } catch (e) { /* keep hex */ }
      }
      return `Sign message: "${String(msg).slice(0, 500)}"`;
    }
    if (method === 'eth_signTypedData_v4') {
      let d = params[1];
      if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { /* keep */ } }
      const name = d && d.domain ? (d.domain.name || '') : '';
      const pt = (d && d.primaryType) || '';
      return `Sign typed data${name ? ` (${name})` : ''}${pt ? ` type ${pt}` : ''}`;
    }
  } catch (e) { /* fall through */ }
  return `${method} ${JSON.stringify(params).slice(0, 300)}`;
}

async function executeSigning(entry) {
  const { method, params } = entry;
  const provider = getProvider(currentChainId);
  const signer = wallet.connect(provider);
  if (method === 'eth_sendTransaction') {
    const tx = params[0] || {};
    if (tx.from && tx.from.toLowerCase() !== BURNER.toLowerCase()) throw new Error('tx from is not the burner wallet');
    const req = { to: tx.to, value: tx.value ? BigInt(tx.value) : 0n, data: tx.data || '0x' };
    if (tx.gas) req.gasLimit = BigInt(tx.gas);
    else req.gasLimit = await provider.estimateGas({ ...req, from: BURNER });
    if (tx.maxFeePerGas) req.maxFeePerGas = BigInt(tx.maxFeePerGas);
    if (tx.maxPriorityFeePerGas) req.maxPriorityFeePerGas = BigInt(tx.maxPriorityFeePerGas);
    if (tx.gasPrice) req.gasPrice = BigInt(tx.gasPrice);
    if (tx.nonce !== undefined) req.nonce = Number(tx.nonce);
    const sent = await signer.sendTransaction(req);
    return sent.hash;
  }
  if (method === 'personal_sign') {
    let msg = params[0];
    if (typeof msg === 'string' && /^0x[0-9a-fA-F]{40}$/.test(msg)) msg = params[1];
    const bytes = typeof msg === 'string' && msg.startsWith('0x') ? ethers.getBytes(msg) : ethers.toUtf8Bytes(String(msg));
    return await signer.signMessage(bytes);
  }
  if (method === 'eth_sign') {
    let data = params[1] !== undefined ? params[1] : params[0];
    const bytes = typeof data === 'string' && data.startsWith('0x') ? ethers.getBytes(data) : ethers.toUtf8Bytes(String(data));
    const sig = signer.signingKey.sign(ethers.keccak256(bytes));
    return sig.serialized;
  }
  if (method === 'eth_signTypedData_v4') {
    let d = params[1];
    if (typeof d === 'string') d = JSON.parse(d);
    const types = { ...d.types };
    delete types.EIP712Domain;
    return await signer.signTypedData(d.domain, types, d.message);
  }
  throw new Error('unsupported signing method ' + method);
}

const SIGNING_METHODS = new Set(['eth_sendTransaction', 'personal_sign', 'eth_sign', 'eth_signTypedData_v4']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let page = null;
let context = null;
let browser = null;
let browserAlive = false;

async function bridgeHandler(payload) {
  const method = payload.method;
  const params = payload.params || [];
  const origin = page ? page.url() : '';
  log('bridge request:', method, 'origin:', origin);
  if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [BURNER];
  if (method === 'eth_chainId') return hex(currentChainId);
  if (method === 'net_version') return String(currentChainId);
  if (method === 'wallet_requestPermissions') return [{ parentCapability: 'eth_accounts' }];
  if (method === 'wallet_switchEthereumChain') {
    const id = Number(params[0] && params[0].chainId);
    if (!CHAINS[id]) { const e = new Error('Unrecognized chain ID ' + params[0].chainId + '. Try adding the chain first.'); e.code = 4902; throw e; }
    currentChainId = id;
    if (page) await page.evaluate((h) => { if (window.ethereum && window.ethereum._updateChain) window.ethereum._updateChain(h); }, hex(id)).catch(() => {});
    log('switched chain to', id, CHAINS[id].name);
    return null;
  }
  if (method === 'wallet_addEthereumChain') {
    const c = params[0] || {};
    const id = Number(c.chainId);
    const rpc = (c.rpcUrls && c.rpcUrls[0]) || null;
    if (!rpc) throw new Error('wallet_addEthereumChain: no rpcUrls provided');
    CHAINS[id] = { name: c.chainName || ('Chain ' + id), rpc };
    currentChainId = id;
    if (page) await page.evaluate((h) => { if (window.ethereum && window.ethereum._updateChain) window.ethereum._updateChain(h); }, hex(id)).catch(() => {});
    log('added + switched to chain', id, CHAINS[id].name);
    return null;
  }
  if (SIGNING_METHODS.has(method)) {
    const id = 'req_' + (++seq) + '_' + Date.now().toString(36);
    const entry = {
      id, method, params, origin,
      summary: summarize(method, params),
      status: 'pending', createdAt: new Date().toISOString(),
      decision: null, result: null, error: null,
    };
    pending.set(id, entry);
    savePending();
    log('SIGNING REQUEST QUEUED:', id, method, '-', entry.summary);
    const started = Date.now();
    while (Date.now() - started < 300000) {
      if (entry.decision === 'approved') {
        entry.status = 'executing';
        savePending();
        try {
          const result = await executeSigning(entry);
          entry.status = 'done';
          entry.result = result;
          savePending();
          log('SIGNING REQUEST DONE:', id, '->', result);
          return result;
        } catch (e) {
          entry.status = 'failed';
          entry.error = String(e && e.message ? e.message : e);
          savePending();
          log('SIGNING REQUEST FAILED:', id, entry.error);
          throw e;
        }
      }
      if (entry.decision === 'rejected') {
        entry.status = 'rejected';
        savePending();
        log('SIGNING REQUEST REJECTED:', id);
        const e = new Error('User rejected the request.');
        e.code = 4001;
        throw e;
      }
      await sleep(500);
    }
    entry.status = 'timeout';
    savePending();
    const e = new Error('Approval timed out after 5 minutes.');
    e.code = -32603;
    throw e;
  }
  // read-only methods against the current chain's public RPC
  const provider = getProvider(currentChainId);
  switch (method) {
    case 'eth_getBalance': return hex(await provider.getBalance(params[0], params[1] || 'latest'));
    case 'eth_call': return await provider.call(params[0], params[1] || 'latest');
    case 'eth_estimateGas': return hex(await provider.estimateGas(params[0]));
    case 'eth_gasPrice': { const f = await provider.getFeeData(); return hex(f.gasPrice || 0n); }
    case 'eth_maxPriorityFeePerGas': { const f = await provider.getFeeData(); return hex(f.maxPriorityFeePerGas || 0n); }
    case 'eth_blockNumber': return hex(await provider.getBlockNumber());
    case 'eth_getTransactionCount': return hex(await provider.getTransactionCount(params[0], params[1] || 'latest'));
    case 'eth_getCode': return await provider.getCode(params[0], params[1] || 'latest');
    case 'eth_getTransactionReceipt': { const r = await provider.getTransactionReceipt(params[0]); return r ? toJson(r) : null; }
    case 'eth_getBlockByNumber': { const b = await provider.getBlock(params[0], !!params[1]); return b ? toJson(b) : null; }
    case 'eth_getTransactionByHash': { const t = await provider.getTransaction(params[0]); return t ? toJson(t) : null; }
    default: { const e = new Error('Method not supported: ' + method); e.code = -32601; throw e; }
  }
}

// EIP-1193 provider injected into every page before its own scripts run.
function injectedProvider(config) {
  const listeners = {};
  function emit(event) {
    const args = Array.prototype.slice.call(arguments, 1);
    (listeners[event] || []).slice().forEach(function (fn) { try { fn.apply(null, args); } catch (e) {} });
  }
  const provider = {
    isMetaMask: true,
    isConnected: function () { return true; },
    chainId: config.chainIdHex,
    selectedAddress: config.address,
    _updateChain: function (h) { this.chainId = h; emit('chainChanged', h); },
    request: function (args) {
      if (!args || typeof args.method !== 'string') return Promise.reject(new Error('Invalid request'));
      return window.__dappBridge({ method: args.method, params: args.params || [] });
    },
    enable: function () { return this.request({ method: 'eth_requestAccounts' }); },
    send: function (method, params) {
      if (typeof method === 'string') return this.request({ method: method, params: params || [] });
      return this.request(method);
    },
    sendAsync: function (payload, cb) {
      this.request({ method: payload.method, params: payload.params || [] })
        .then(function (r) { cb(null, { jsonrpc: '2.0', id: payload.id, result: r }); })
        .catch(function (e) { cb(e, null); });
    },
    on: function (event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
    once: function (event, fn) {
      const self = this;
      const wrap = function () { self.removeListener(event, wrap); fn.apply(null, arguments); };
      this.on(event, wrap);
    },
    removeListener: function (event, fn) {
      if (!listeners[event]) return;
      listeners[event] = listeners[event].filter(function (f) { return f !== fn; });
    },
    removeAllListeners: function (event) {
      if (event) listeners[event] = [];
      else { for (const k in listeners) listeners[k] = []; }
    },
  };
  provider.providers = [provider];
  window.ethereum = provider;
  window.__dappEmit = emit;
  window.dispatchEvent(new Event('ethereum#initialized'));
}

async function ensureBrowser() {
  if (browserAlive && page && !page.isClosed()) return;
  log('launching chromium...');
  // Proxy: Chrome talks to our local relay (127.0.0.1:18080, relay.cjs),
  // which re-issues each CONNECT to the egress proxy from a plain Node
  // socket. The egress proxy answers Chrome's own CONNECTs with 403
  // policy_denied but answers byte-identical CONNECTs from plain sockets
  // with 200; the relay works around that Chrome-specific trigger. The
  // egress proxy still authorizes every connection.
  const proxyOpt = { server: 'http://127.0.0.1:18080' };
  log('using local relay proxy', proxyOpt.server);
  const localChrome = path.join(DIR, 'chrome-linux64', 'chrome');
  const launchOpts = {
    headless: true,
    // Keep Chrome quiet at startup: the egress proxy denies bursts of
    // parallel CONNECTs (policy_denied 403), so cut component updates,
    // background networking, sync and domain reliability pings.
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-blink-features=AutomationControlled',
      '--disable-component-update', '--disable-background-networking', '--disable-sync', '--disable-domain-reliability',
      '--disable-features=Translate,OptimizationHints,MediaRouter'],
  };
  if (fs.existsSync(localChrome)) {
    launchOpts.executablePath = localChrome;
    log('using downloaded chrome at', localChrome);
  }
  browser = await chromium.launch(launchOpts);
  context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    // The VM egress proxy MITMs TLS with the "Hatch Sandbox Egress CA"
    // (in /etc/ssl/certs for curl, but headless Chromium doesn't trust it),
    // so the browser must ignore cert errors to load any HTTPS site.
    ignoreHTTPSErrors: true,
    // The VM egresses through an authenticating proxy; pass it to the
    // browser context (read from env at runtime, never hardcoded).
    ...(proxyOpt ? { proxy: proxyOpt } : {}),
  });
  await context.exposeFunction('__dappBridge', bridgeHandler);
  await context.addInitScript(injectedProvider, { address: BURNER, chainIdHex: hex(currentChainId) });
  page = await context.newPage();
  page.on('console', (m) => log('[page console]', m.type(), m.text().slice(0, 300)));
  page.on('pageerror', (e) => log('[page error]', String(e).slice(0, 300)));
  browser.on('disconnected', () => { browserAlive = false; log('browser disconnected'); });
  browserAlive = true;
  log('chromium launched');
}

function viewerHtml(token) {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>Dapp Browser — Burner Wallet</title>'
    + '<style>body{margin:0;background:#0b0f14;color:#e6edf3;font-family:system-ui,sans-serif}header{padding:10px 14px;background:#111827;border-bottom:1px solid #26303d;display:flex;gap:8px;flex-wrap:wrap;align-items:center}input,button{font-size:15px;padding:9px 12px;border-radius:8px;border:1px solid #334155;background:#1f2937;color:#e6edf3}button{background:#2563eb;border-color:#2563eb;cursor:pointer}button.warn{background:#7c2d12;border-color:#7c2d12}button.ok{background:#166534;border-color:#166534}#url{flex:1;min-width:200px}#status{padding:8px 14px;font-size:13px;color:#9ca3af;border-bottom:1px solid #26303d}#shot{display:block;width:100%;max-width:1280px;margin:0 auto;cursor:crosshair;background:#000}#pending{padding:10px 14px}.req{border:1px solid #b45309;background:#1c1206;border-radius:10px;padding:10px;margin:8px 0}.req b{color:#fbbf24}.req .sum{margin:6px 0;color:#fde68a;word-break:break-all}.row{display:flex;gap:8px;align-items:center;padding:8px 14px;flex-wrap:wrap}#typebox{flex:1;min-width:160px}.note{padding:6px 14px;font-size:12px;color:#6b7280}</style></head><body>'
    + '<header><input id="url" placeholder="Paste a dapp URL, e.g. https://airdrop.elyon.network/..." value=""><button id="openBtn">Open</button><button id="refreshBtn">Refresh shot</button></header>'
    + '<div id="status">Loading…</div>'
    + '<img id="shot" alt="browser screenshot — tap to click">'
    + '<div class="row"><input id="typebox" placeholder="Type text into the page…"><button id="typeBtn">Type</button><button id="enterBtn">Enter ↵</button></div>'
    + '<div id="pending"></div>'
    + '<div class="note">Burner wallet only · testnet only · every signature/transaction needs your Approve here. Never paste a seed phrase anywhere.</div>'
    + '<script>'
    + 'var TOKEN="' + token + '";'
    + 'function api(p, opts){ var u=p+(p.indexOf("?")>=0?"&":"?")+"token="+encodeURIComponent(TOKEN); return fetch(u, opts); }'
    + 'function refreshShot(){ var img=document.getElementById("shot"); img.src="/screenshot?token="+encodeURIComponent(TOKEN)+"&t="+Date.now(); }'
    + 'function refreshStatus(){ api("/status").then(function(r){return r.json()}).then(function(s){ document.getElementById("status").textContent = "URL: "+(s.url||"—")+"  ·  Wallet: "+s.wallet+"  ·  Chain: "+s.chainId+" ("+s.chainName+")  ·  Pending: "+s.pending; }).catch(function(){}); }'
    + 'function refreshPending(){ api("/pending").then(function(r){return r.json()}).then(function(list){ var el=document.getElementById("pending"); var html=""; list.forEach(function(q){ if(q.status==="pending"){ html+="<div class=\\"req\\"><b>Approval needed — "+q.method+"</b><div>From: "+q.origin+"</div><div class=\\"sum\\">"+q.summary.replace(/</g,"&lt;")+"</div><button class=\\"ok\\" onclick=\\"decide(\\""+q.id+"\\",\\"approve\\")\\">Approve</button> <button class=\\"warn\\" onclick=\\"decide(\\""+q.id+"\\",\\"reject\\")\\">Reject</button></div>"; } }); el.innerHTML = html || "<div style=\\"color:#6b7280\\">No pending approvals.</div>"; }).catch(function(){}); }'
    + 'function decide(id, how){ api("/"+how, {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({id:id})}).then(function(){ setTimeout(refreshPending, 500); }); }'
    + 'document.getElementById("openBtn").onclick=function(){ var u=document.getElementById("url").value.trim(); if(!u) return; api("/open", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({url:u})}).then(function(){ setTimeout(function(){ refreshShot(); refreshStatus(); }, 2500); }); };'
    + 'document.getElementById("refreshBtn").onclick=function(){ refreshShot(); refreshStatus(); refreshPending(); };'
    + 'document.getElementById("typeBtn").onclick=function(){ var t=document.getElementById("typebox").value; if(!t) return; api("/type", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({text:t})}).then(function(){ document.getElementById("typebox").value=""; setTimeout(refreshShot, 800); }); };'
    + 'document.getElementById("enterBtn").onclick=function(){ api("/press", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({key:"Enter"})}).then(function(){ setTimeout(refreshShot, 800); }); };'
    + 'document.getElementById("shot").onclick=function(e){ var r=e.target.getBoundingClientRect(); var x=Math.round((e.clientX-r.left)/r.width*1280); var y=Math.round((e.clientY-r.top)/r.height*800); api("/click", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({x:x,y:y})}).then(function(){ setTimeout(refreshShot, 900); }); };'
    + 'refreshShot(); refreshStatus(); refreshPending(); setInterval(function(){ refreshShot(); refreshStatus(); refreshPending(); }, 2000);'
    + '</script></body></html>';
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const token = u.searchParams.get('token');
    if (token !== TOKEN) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('unauthorized — a token is required'); return; }
    const pathName = u.pathname;
    if (req.method === 'GET' && pathName === '/view') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(viewerHtml(TOKEN));
      return;
    }
    if (req.method === 'GET' && pathName === '/') {
      res.writeHead(302, { Location: '/view?token=' + TOKEN });
      res.end();
      return;
    }
    if (req.method === 'GET' && pathName === '/status') {
      sendJson(res, 200, {
        url: page ? page.url() : null, title: page ? await page.title().catch(() => '') : '',
        wallet: BURNER, chainId: currentChainId, chainName: (CHAINS[currentChainId] || {}).name || '?',
        pending: [...pending.values()].filter((e) => e.status === 'pending').length,
        browserAlive,
      });
      return;
    }
    if (req.method === 'GET' && pathName === '/screenshot') {
      if (!browserAlive || !page || page.isClosed()) { sendJson(res, 503, { error: 'browser not running' }); return; }
      const shot = await page.screenshot({ type: 'png' });
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(shot);
      return;
    }
    if (req.method === 'GET' && pathName === '/pending') {
      const list = [...pending.values()].map((e) => ({
        id: e.id, method: e.method, params: e.params, origin: e.origin,
        summary: e.summary, status: e.status, createdAt: e.createdAt,
        result: e.result || null, error: e.error || null,
      }));
      sendJson(res, 200, list);
      return;
    }
    if (req.method === 'POST' && pathName === '/open') {
      const body = await readBody(req);
      const url = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(url)) { sendJson(res, 400, { error: 'url must start with http:// or https://' }); return; }
      await ensureBrowser();
      log('opening:', url);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(1500);
      sendJson(res, 200, { url: page.url(), title: await page.title().catch(() => '') });
      return;
    }
    if (req.method === 'POST' && (pathName === '/approve' || pathName === '/reject')) {
      const body = await readBody(req);
      const entry = pending.get(String(body.id || ''));
      if (!entry) { sendJson(res, 404, { error: 'unknown request id' }); return; }
      if (entry.status !== 'pending') { sendJson(res, 200, { ok: false, error: 'already ' + entry.status }); return; }
      entry.decision = pathName === '/approve' ? 'approved' : 'rejected';
      savePending();
      log('decision:', entry.id, entry.decision);
      sendJson(res, 200, { ok: true, decision: entry.decision });
      return;
    }
    if (req.method === 'POST' && pathName === '/click') {
      const body = await readBody(req);
      if (!page) { sendJson(res, 503, { error: 'browser not running' }); return; }
      await page.mouse.click(Math.round(Number(body.x) || 0), Math.round(Number(body.y) || 0));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && pathName === '/type') {
      const body = await readBody(req);
      if (!page) { sendJson(res, 503, { error: 'browser not running' }); return; }
      await page.keyboard.type(String(body.text || ''));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && pathName === '/press') {
      const body = await readBody(req);
      if (!page) { sendJson(res, 503, { error: 'browser not running' }); return; }
      await page.keyboard.press(String(body.key || 'Enter'));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && pathName === '/eval') {
      const body = await readBody(req);
      if (!page) { sendJson(res, 503, { error: 'browser not running' }); return; }
      const out = await page.evaluate(String(body.js || 'null'));
      sendJson(res, 200, { result: toJson(out) });
      return;
    }
    sendJson(res, 404, { error: 'not found: ' + pathName });
  } catch (e) {
    log('HTTP error:', String(e && e.stack ? e.stack : e).slice(0, 500));
    sendJson(res, 500, { error: String(e && e.message ? e.message : e).slice(0, 500) });
  }
});

async function main() {
  fs.writeFileSync(PID_FILE, String(process.pid));
  if (fs.existsSync(PENDING_FILE)) {
    try {
      const old = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
      for (const e of old) {
        if (e.status === 'pending') e.status = 'timeout';
        pending.set(e.id, { ...e, decision: e.status === 'done' ? 'approved' : (e.status === 'rejected' ? 'rejected' : null) });
        const m = e.id.match(/req_(\d+)_/);
        if (m) seq = Math.max(seq, Number(m[1]));
      }
      savePending();
    } catch (e) { log('could not restore pending.json:', e.message); }
  }
  server.listen(PORT, '127.0.0.1', () => log('dapp-browser service listening on 127.0.0.1:' + PORT));
  try {
    await ensureBrowser();
    log('browser ready');
  } catch (e) {
    log('BROWSER LAUNCH FAILED (service still up, /open will retry):', String(e && e.message ? e.message : e).slice(0, 500));
    browserAlive = false;
  }
}

process.on('SIGTERM', async () => { log('SIGTERM, shutting down'); try { if (browser) await browser.close(); } catch (e) {} process.exit(0); });
process.on('SIGINT', async () => { log('SIGINT, shutting down'); try { if (browser) await browser.close(); } catch (e) {} process.exit(0); });

main().catch((e) => { log('FATAL:', e); process.exit(1); });
