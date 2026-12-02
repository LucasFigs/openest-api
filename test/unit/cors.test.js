// CORS + Private Network Access: web na Vercel/localhost falando com a API
// local (localhost:3000 ou túnel HTTPS).
//   node --test test/unit/cors.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const cors = require('cors');
const { corsOptions, privateNetworkAccess, isOrigemPermitida } = require('../../src/config/cors');

test('aceita dev local em qualquer porta, rede privada e a Vercel', () => {
  for (const o of [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:4173',
    'http://192.168.1.4:8081',
    'http://10.0.0.7:19006',
    'https://openest-web.vercel.app',
    'https://openest-web-git-feat-x-lucas.vercel.app',
    'https://openest-web.vercel.app/',
  ]) {
    assert.ok(isOrigemPermitida(o), o);
  }
});

test('requisição sem Origin (app nativo, curl) passa', () => {
  assert.ok(isOrigemPermitida(undefined));
});

test('recusa origens desconhecidas e imitações da Vercel', () => {
  for (const o of [
    'https://site-malicioso.com',
    'https://vercel.app.evil.com',
    'http://openest.vercel.app', // Vercel sempre é https
    'https://evil.com/.vercel.app',
    'http://172.32.0.1:3000',
  ]) {
    assert.ok(!isOrigemPermitida(o), o);
  }
});

test('FRONTEND_URL aceita várias URLs separadas por vírgula', () => {
  const env = { FRONTEND_URL: 'https://openest.app/, https://demo.trycloudflare.com' };
  assert.ok(isOrigemPermitida('https://openest.app', env));
  assert.ok(isOrigemPermitida('https://demo.trycloudflare.com', env));
  assert.ok(!isOrigemPermitida('https://outro.trycloudflare.com', env));
});

async function comServidor(fn) {
  const app = express();
  app.use(privateNetworkAccess);
  app.use(cors(corsOptions));
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('preflight da Vercel recebe CORS + Allow-Private-Network', async () => {
  await comServidor(async (base) => {
    const res = await fetch(`${base}/api/ping`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://openest-web.vercel.app',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://openest-web.vercel.app');
    assert.equal(res.headers.get('access-control-allow-private-network'), 'true');
    assert.match(res.headers.get('access-control-allow-headers'), /Authorization/i);
  });
});

test('origem desconhecida não recebe headers (e não vira 500)', async () => {
  await comServidor(async (base) => {
    const res = await fetch(`${base}/api/ping`, {
      headers: { Origin: 'https://site-malicioso.com', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('access-control-allow-private-network'), null);
  });
});
