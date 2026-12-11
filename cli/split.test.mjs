import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCli } from './app.mjs';

test('official backend may open only its paired static approval site without moving stored credentials', async () => {
  const origin = 'https://moyu-calendar-mcp.onrender.com';
  const web = 'https://moyu-calendar.onrender.com';
  const opened = [], stored = [], requests = [];
  const result = await runCli(['login', '--read-only', '--json'], {
    env: {}, stdout: () => {}, stderr: () => {}, wait: async () => {}, open: url => opened.push(url),
    credentials: { load: async () => null, save: async (...args) => stored.push(args) },
    fetcher: async url => {
      requests.push(url.href); assert.equal(url.origin, origin);
      return url.pathname.endsWith('/device')
        ? Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${web}/cli.html?code=ABCDE-12345`, interval: 5, expires_in: 600 })
        : Response.json({ access_token: 't'.repeat(43), token_type: 'Bearer', scopes: ['watchlist:read'] });
    },
  });
  assert.equal(result, 0);
  assert.deepEqual(opened, [`${web}/cli.html?code=ABCDE-12345`]);
  assert.deepEqual(stored, [[origin, 't'.repeat(43)]]);
  assert.equal(requests.length, 2);
});

test('custom backends cannot nominate the official static site or arbitrary third-party approval pages', async () => {
  for (const [origin, target] of [
    ['https://custom.example', 'https://moyu-calendar.onrender.com'],
    ['https://moyu-calendar-mcp.onrender.com', 'https://foreign.example'],
  ]) {
    let opened = false, stored = false;
    const result = await runCli(['login', '--json'], {
      env: { MOYU_SERVER: origin }, stdout: () => {}, stderr: () => {}, open: () => { opened = true; },
      credentials: { load: async () => null, save: async () => { stored = true; } },
      fetcher: async () => Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${target}/cli.html?code=ABCDE-12345`, interval: 5, expires_in: 600 }),
    });
    assert.equal(result, 1); assert.equal(opened, false); assert.equal(stored, false);
  }
});
