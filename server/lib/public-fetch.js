// fetch() for a URL that came from outside (a tenant's settings, a sitemap, a scraped page, a model).
// Every hop (first request and each redirect) is checked, and the address that is checked is the address that is connected to:
// the check runs inside the socket's own DNS lookup, so a hostname that answers public to a pre-check and private to the
// connection (DNS rebinding) cannot get through. Private, loopback, link-local, reserved and cloud-metadata addresses are refused.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { isPublicIp } from '../free-audit/urlGuard.js';

const MAX_REDIRECTS = 5;
const blockedErr = () => Object.assign(new Error('blocked: private/local address'), { code: 'blocked_target' });
const isLoopback = (ip) => ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.')) || /^::ffff:127\./i.test(ip);

// Local fixture servers in the e2e tests only (loopback, never link-local or metadata). Three locks: the flag, not production,
// AND a Node test-runner child (NODE_TEST_CONTEXT is set by `node --test` itself), so a stray flag on a server that forgot NODE_ENV cannot open it.
const localOk = () => process.env.PUBLIC_FETCH_ALLOW_LOCAL === '1' && process.env.NODE_ENV !== 'production' && Boolean(process.env.NODE_TEST_CONTEXT);
const addressOk = (ip) => isPublicIp(ip) || (localOk() && isLoopback(ip));

async function assertHostOk(u) {
  // Imported on first use: this module sits under many importers whose tests replace page-content.js with a partial mock.
  const { isPrivateOrLocalHost } = await import('../agents/lib/page-content.js');
  if (!/^https?:$/.test(u.protocol)) throw blockedErr();
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) { if (!addressOk(host)) throw blockedErr(); return; }
  if (isPrivateOrLocalHost(u.hostname) && !(localOk() && /^localhost$/i.test(host))) throw blockedErr();
}

// Validates every address the name resolves to, then hands exactly those addresses to the connection.
const guardedLookup = (resolve) => (hostname, opts, cb) => {
  resolve(hostname, { all: true, verbatim: true }).then((recs) => {
    if (!recs.length || !recs.every((r) => addressOk(r.address))) return cb(blockedErr());
    if (opts && opts.all) cb(null, recs); else cb(null, recs[0].address, recs[0].family);
  }, cb);
};

function oneHop(u, { method, headers, body, signal }, resolve) {
  return new Promise((ok, fail) => {
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, signal, lookup: guardedLookup(resolve) }, (res) => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      const inflate = enc === 'gzip' ? zlib.createGunzip() : enc === 'br' ? zlib.createBrotliDecompress() : enc === 'deflate' ? zlib.createInflate() : null;
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (!(inflate && /^content-(encoding|length)$/.test(k))) for (const x of [].concat(v)) h.append(k, x);
      const empty = [204, 205, 304].includes(res.statusCode) || method === 'HEAD';
      if (empty) res.resume();
      ok({ status: res.statusCode, headers: h, stream: empty ? null : inflate ? res.pipe(inflate) : res, req });
    });
    req.on('error', fail);
    req.end(body);
  });
}

// `init` is the subset of fetch options the callers use: method, headers, body (string or Buffer), signal, redirect ('follow' default | 'manual' | 'error').
export async function publicFetch(url, init = {}, { resolve = dns.lookup } = {}) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error('blocked: invalid URL'); }
  let method = (init.method || 'GET').toUpperCase();
  let body = init.body;
  const headers = Object.fromEntries(new Headers(init.headers || {}));
  const redirect = init.redirect || 'follow';
  for (let hop = 0; ; hop++) {
    await assertHostOk(u);
    const r = await oneHop(u, { method, headers, body, signal: init.signal }, resolve);
    const loc = r.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(r.status) && loc && redirect !== 'manual') {
      r.stream?.destroy();
      if (redirect === 'error') throw new TypeError('redirect mode is set to error');
      if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
      const next = new URL(loc, u);
      if (next.origin !== u.origin) for (const k of ['authorization', 'cookie', 'proxy-authorization']) delete headers[k];
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; delete headers['content-type']; delete headers['content-length']; }
      u = next;
      continue;
    }
    const res = new Response(r.stream ? Readable.toWeb(r.stream) : null, { status: r.status, headers: r.headers });
    Object.defineProperty(res, 'url', { value: u.href });
    return res;
  }
}
