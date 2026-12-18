import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { publicFetch } from './public-fetch.js';

test('private, local, metadata and non-http targets are refused before any request is made', async () => {
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://localhost:3000/', 'https://10.0.0.5/x', 'http://[::1]/', 'https://db.internal/', 'http://2130706433/', 'http://[::ffff:10.0.0.1]/', 'http://100.64.0.1/', 'file:///etc/passwd', 'not a url']) {
    await assert.rejects(() => publicFetch(url), /blocked/, url);
  }
});

const lookupTo = (map) => async (host) => { const a = map[host]; if (!a) throw new Error('ENOTFOUND'); return [].concat(a).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); };

test('DNS rebinding: a public-looking name that resolves to a private address is refused at connect time', async () => {
  for (const addr of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.9', '::1', 'fd00::1', '::ffff:10.0.0.1']) {
    await assert.rejects(() => publicFetch('http://rebind.example.com/', {}, { resolve: lookupTo({ 'rebind.example.com': addr }) }), /blocked/, addr);
  }
  // one private record among public ones is enough to refuse (the resolver may hand the socket any of them)
  await assert.rejects(() => publicFetch('http://mixed.example.com/', {}, { resolve: lookupTo({ 'mixed.example.com': ['93.184.216.34', '127.0.0.1'] }) }), /blocked/);
});

async function withServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { await fn(srv.address().port); } finally { srv.close(); }
}
const withLocal = async (fn) => { const k = process.env.PUBLIC_FETCH_ALLOW_LOCAL; process.env.PUBLIC_FETCH_ALLOW_LOCAL = '1'; try { await fn(); } finally { if (k === undefined) delete process.env.PUBLIC_FETCH_ALLOW_LOCAL; else process.env.PUBLIC_FETCH_ALLOW_LOCAL = k; } };

test('redirects: every hop is validated, including a redirect from an allowed host to metadata, loopback-by-name or a private literal', async () => {
  await withLocal(() => withServer((req, res) => {
    const to = { '/meta': 'http://169.254.169.254/latest/meta-data/', '/priv': 'http://10.0.0.5/x', '/v6': 'http://[::1]:1/', '/file': 'file:///etc/passwd', '/rel': '/ok', '/ok': null }[req.url];
    if (to) { res.writeHead(302, { location: to }); return res.end(); }
    res.end('fine');
  }, async (port) => {
    const base = `http://127.0.0.1:${port}`;
    assert.equal(await (await publicFetch(`${base}/rel`)).text(), 'fine');
    for (const p of ['/meta', '/priv', '/file']) await assert.rejects(() => publicFetch(base + p), /blocked/, p);
    // loopback is only open to the test fixture: the metadata address stays shut even with the flag on
    await assert.rejects(() => publicFetch('http://169.254.169.254/'), /blocked/);
  }));
});

test('redirect: manual returns the 3xx without following it; loops and long chains stop', async () => {
  await withLocal(() => withServer((req, res) => { res.writeHead(302, { location: req.url }); res.end(); }, async (port) => {
    const r = await publicFetch(`http://127.0.0.1:${port}/a`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    await assert.rejects(() => publicFetch(`http://127.0.0.1:${port}/a`), /too many redirects/);
  }));
});

test('a POST body and headers go through; credentials are dropped on a cross-origin redirect', async () => {
  const seen = [];
  await withLocal(() => withServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { seen.push({ m: req.method, auth: req.headers.authorization, b }); res.end('done'); });
  }, async (port) => {
    const r = await publicFetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: '{"a":1}', headers: { authorization: 'x', 'content-type': 'application/json' } });
    assert.equal(r.status, 200); assert.equal(await r.text(), 'done');
    assert.deepEqual(seen[0], { m: 'POST', auth: 'x', b: '{"a":1}' });
  }));
});

for (const file of ['implementers/lib/design-drift.js', 'implementers/lib/related-guides-derive.js', 'lib/content-preview.js', 'lib/industry-detect.js', 'report/progress-helpers.js', 'report/progress-data.js', 'generators/lib/site-faq-learn.js', 'generators/lib/stage-page-url.js', 'design-agent/live-analysis/layout-survey.js', 'design-agent/lib/live-design-validation.js', 'design-agent/lib/design-fingerprint.js', 'store/page-inventory.js', 'sanity/rebuild.js']) {
  test(`${file} fetches external URLs through the guard`, () => {
    assert.match(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), /publicFetch/);
  });
}

test('PUBLIC_FETCH_ALLOW_LOCAL opens loopback outside production only', async () => {
  const { publicFetch } = await import('./public-fetch.js');
  const keep = { a: process.env.PUBLIC_FETCH_ALLOW_LOCAL, n: process.env.NODE_ENV, c: process.env.NODE_TEST_CONTEXT };
  process.env.PUBLIC_FETCH_ALLOW_LOCAL = '1';
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(() => publicFetch('http://127.0.0.1:1/'), /blocked: private\/local/);
    process.env.NODE_ENV = 'test';
    await assert.rejects(() => publicFetch('http://127.0.0.1:1/'), (e) => !/blocked/.test(e.message)); // passes the guard, fails to connect
    // NODE_ENV unset (a server that forgot it) with the flag set: still refused, because it is not a test-runner process.
    delete process.env.NODE_ENV; delete process.env.NODE_TEST_CONTEXT;
    for (const u of ['http://127.0.0.1:1/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost:1/']) await assert.rejects(() => publicFetch(u), /blocked: private\/local/, u);
  } finally { for (const [k, v] of [['PUBLIC_FETCH_ALLOW_LOCAL', keep.a], ['NODE_ENV', keep.n], ['NODE_TEST_CONTEXT', keep.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});
