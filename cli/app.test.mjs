import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runCli } from './app.mjs';
import { discoveryQuotes } from '../scripts/test-discovery.mjs';

const origin = 'https://calendar.example.test';
const token = 'moyu_test_fixture_not_a_real_credential';
function harness(fetcher = async () => { throw Error('Unexpected request'); }, options = {}) {
  let output = '', errors = '';
  const saved = new Map([[origin, token]]), calls = [];
  return {
    saved, calls,
    get output() { return output; }, get errors() { return errors; },
    run: args => runCli(args, {
      env: { MOYU_SERVER: origin },
      credentials: { load: async server => saved.get(server), save: async (server, value) => saved.set(server, value), remove: async server => saved.delete(server) },
      fetcher: async (url, init) => { calls.push({ url: String(url), init }); return fetcher(new URL(url), init); },
      stdout: text => { output += text; }, stderr: text => { errors += text; },
      ...options,
    }),
  };
}

test('the actual executable exposes help and returns a safe JSON error with exit status one', async () => {
  const execute = args => promisify(execFile)(process.execPath, [fileURLToPath(new URL('./bin.mjs', import.meta.url)), ...args], { env: {}, timeout: 10000 });
  const help = await execute(['--help']);
  assert.match(help.stdout, /moyu login/);
  assert.equal(help.stderr, '');
  await assert.rejects(execute(['unknown', '--json']), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(JSON.parse(error.stderr).error.code, 'invalid_input');
    return true;
  });
});

test('help is discoverable without authentication or network access', async () => {
  const cli = harness();
  assert.equal(await cli.run(['--help']), 0);
  for (const command of ['login', 'logout', 'whoami', 'market search', 'watchlist list', 'watchlist add', 'watchlist remove', '--json']) assert.ok(cli.output.includes(command));
  assert.equal(cli.calls.length, 0);
});

test('machine-readable identity uses only the scoped bearer transport', async () => {
  const cli = harness(async (url, init) => {
    assert.equal(url.href, `${origin}/api/cli/account`);
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Cookie, undefined);
    return Response.json({ user: { id: 'user-one', name: 'First user' }, scopes: ['watchlist:read'] });
  });
  assert.equal(await cli.run(['whoami', '--json']), 0);
  assert.equal(JSON.parse(cli.output).user.id, 'user-one');
  assert.equal(cli.errors, '');
  assert.ok(!cli.output.includes(token));
});

test('favorites use canonical IDs and the same selected-state contract as the browser', async () => {
  const cli = harness(async (url, init) => {
    if (url.pathname === '/api/cli/watchlist') return Response.json({ ids: ['gold', 'usAAPL'] });
    assert.equal(url.pathname, '/api/cli/watchlist/item');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { id: 'usAAPL', selected: true });
    return Response.json({ ids: ['gold', 'usAAPL'] });
  });
  assert.equal(await cli.run(['watchlist', 'list', '--json']), 0);
  assert.deepEqual(JSON.parse(cli.output).ids, ['gold', 'usAAPL']);
  const add = harness(async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), { id: 'usAAPL', selected: true });
    return Response.json({ ids: ['usAAPL'] });
  });
  assert.equal(await add.run(['watchlist', 'add', 'AAPL', '--json']), 0);
  const remove = harness(async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), { id: 'usAAPL', selected: false });
    return Response.json({ ids: [] });
  });
  assert.equal(await remove.run(['watchlist', 'remove', 'usAAPL', '--json']), 0);
});

test('public search verifies actual quote metadata and never sends an account credential', async () => {
  const cli = harness(async (url, init) => {
    assert.equal(init.headers?.Authorization, undefined);
    if (url.origin === origin) {
      assert.equal(url.pathname, '/api/market/search');
      assert.equal(url.searchParams.get('q'), 'AAPL');
      return Response.json({ items: [{ id: 'usAAPL', name: ['Untrusted label', 'Untrusted label'] }] });
    }
    assert.equal(url.hostname, 'qt.gtimg.cn');
    return new Response(discoveryQuotes);
  });
  assert.equal(await cli.run(['market', 'search', 'AAPL', '--json']), 0);
  const result = JSON.parse(cli.output).items.find(item => item.id === 'usAAPL');
  assert.equal(result.name, 'Apple');
  assert.equal(result.currency, 'USD');
  assert.equal(result.type, 'stock');
  assert.equal(result.verified, true);
  assert.equal(result.price, 210);
  assert.equal(cli.errors, '');
});

test('invalid commands and missing credentials fail before making a request', async () => {
  for (const args of [['watchlist', 'add', 'https://untrusted.test'], ['watchlist', 'add'], ['whoami', '--token', token], ['unknown'], ['--server', 'http://untrusted.test', 'whoami']]) {
    const cli = harness();
    assert.notEqual(await cli.run([...args, '--json']), 0);
    assert.equal(cli.calls.length, 0);
    assert.ok(JSON.parse(cli.errors).error.code);
    assert.ok(!cli.output.includes(token) && !cli.errors.includes(token));
  }
  const cli = harness(); cli.saved.clear();
  assert.notEqual(await cli.run(['whoami', '--json']), 0);
  assert.equal(JSON.parse(cli.errors).error.code, 'not_authenticated');
  assert.equal(cli.calls.length, 0);
});

test('API failures are safe JSON errors with nonzero exit status', async () => {
  for (const [status, code] of [[401, 'not_authenticated'], [403, 'forbidden'], [422, 'watchlist_limit'], [429, 'busy'], [503, 'unavailable']]) {
    const cli = harness(async () => Response.json({ error: token }, { status }));
    assert.notEqual(await cli.run(['whoami', '--json']), 0);
    assert.equal(JSON.parse(cli.errors).error.code, code);
    assert.equal(cli.output, '');
    assert.ok(!cli.errors.includes(token));
  }
  const cli = harness(async () => { throw Error(`transport failure ${token}`); });
  assert.notEqual(await cli.run(['whoami', '--json']), 0);
  assert.equal(JSON.parse(cli.errors).error.code, 'unavailable');
  assert.ok(!cli.errors.includes(token));
});

test('logout confirms server revocation before removing the OS credential', async () => {
  const cli = harness(async url => {
    assert.equal(url.pathname, '/api/cli/logout');
    return Response.json({ revoked: true });
  });
  assert.equal(await cli.run(['logout', '--json']), 0);
  assert.equal(cli.saved.has(origin), false);
  const failed = harness(async () => new Response(null, { status: 503 }));
  assert.notEqual(await failed.run(['logout', '--json']), 0);
  assert.equal(failed.saved.get(origin), token);
});

test('device login opens only its own approval page and saves only the exchanged credential', async () => {
  const deviceCode = 'd'.repeat(43), accessToken = 't'.repeat(43), opened = [], waits = [];
  let polls = 0;
  const cli = harness(async (url, init) => {
    if (url.pathname.endsWith('/device')) {
      assert.deepEqual(JSON.parse(init.body), { scopes: ['watchlist:read'] });
      return Response.json({ device_code: deviceCode, user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
    }
    assert.equal(url.pathname, '/api/cli/token');
    assert.deepEqual(JSON.parse(init.body), { device_code: deviceCode });
    return ++polls === 1 ? Response.json({ error: 'authorization_pending' }, { status: 428 }) : Response.json({ access_token: accessToken, token_type: 'Bearer', scopes: ['watchlist:read'], expires_at: '2027-01-01T00:00:00Z' });
  }, { open: url => opened.push(url), wait: async ms => { waits.push(ms); } });
  cli.saved.clear();
  assert.equal(await cli.run(['login', '--read-only', '--json']), 0);
  assert.deepEqual(opened, [`${origin}/cli.html?code=ABCDE-12345`]);
  assert.deepEqual(waits, [5000, 5000]);
  assert.equal(cli.saved.get(origin), accessToken);
  assert.equal(JSON.parse(cli.output).authenticated, true);
  assert.ok(!cli.output.includes(accessToken) && !cli.errors.includes(deviceCode));
});

test('failed keyring persistence revokes the exchanged credential and never prints it', async () => {
  const accessToken = 't'.repeat(43);
  let revoked = false;
  const cli = harness(async url => {
    if (url.pathname.endsWith('/device')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: accessToken, token_type: 'Bearer' });
    assert.equal(url.pathname, '/api/cli/logout'); revoked = true; return Response.json({ revoked: true });
  }, { credentials: { load: async () => null, save: async () => { throw Error('Keyring unavailable'); } }, wait: async () => {} });
  assert.notEqual(await cli.run(['login', '--no-open', '--json']), 0);
  assert.equal(revoked, true);
  assert.equal(JSON.parse(cli.errors.trim().split('\n').at(-1)).error.code, 'credential_store_unavailable');
  assert.ok(!cli.output.includes(accessToken) && !cli.errors.includes(accessToken));
});

test('a compromised authorization response cannot open a foreign browser URL', async () => {
  let opened = false;
  const cli = harness(async () => Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: 'https://foreign.test/cli.html?code=ABCDE-12345', expires_in: 600, interval: 5 }), { open: () => { opened = true; } });
  cli.saved.clear();
  assert.notEqual(await cli.run(['login', '--json']), 0);
  assert.equal(opened, false);
  assert.equal(cli.calls.length, 1);
});

test('an expired device login reports expiry without polling again or saving a credential', async () => {
  let polls = 0, saved = false;
  const cli = harness(async url => {
    if (url.pathname.endsWith('/device')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
    polls++;
    return Response.json({ error: 'expired' }, { status: 400 });
  }, { credentials: { load: async () => null, save: async () => { saved = true; } }, wait: async () => {} });
  assert.notEqual(await cli.run(['login', '--no-open', '--json']), 0);
  assert.equal(JSON.parse(cli.errors.trim().split('\n').at(-1)).error.code, 'expired');
  assert.equal(polls, 1);
  assert.equal(saved, false);
  assert.equal(cli.output, '');
});

test('a full credential allowance stops login instead of retrying it as transient backpressure', async () => {
  const controller = new AbortController();
  let waits = 0, polls = 0;
  const cli = harness(async url => {
    if (url.pathname.endsWith('/device')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
    polls++;
    return Response.json({ error: 'credential_limit' }, { status: 429 });
  }, { credentials: { load: async () => null }, signal: controller.signal, wait: async () => { if (++waits > 1) { controller.abort(); controller.signal.throwIfAborted(); } } });
  assert.notEqual(await cli.run(['login', '--no-open', '--json']), 0);
  assert.equal(JSON.parse(cli.errors.trim().split('\n').at(-1)).error.code, 'credential_limit');
  assert.equal(polls, 1);
  assert.equal(waits, 1);
  assert.equal(cli.output, '');
});

test('cancelling public search cannot become a successful unverified fallback', async () => {
  const controller = new AbortController();
  const cli = harness(async (url, init) => {
    if (url.origin === origin) controller.abort();
    init.signal.throwIfAborted();
    throw Error('Unexpected request');
  }, { signal: controller.signal });
  assert.notEqual(await cli.run(['market', 'search', 'AAPL', '--json']), 0);
  assert.equal(cli.output, '');
  assert.equal(JSON.parse(cli.errors).error.code, 'expired');
  assert.equal(cli.calls.length, 1);
});

test('cancelling quote verification cannot emit a successful search result', async () => {
  const controller = new AbortController();
  const cli = harness(async (url, init) => {
    if (url.origin === origin) return Response.json({ items: [] });
    controller.abort();
    init.signal.throwIfAborted();
  }, { signal: controller.signal });
  assert.notEqual(await cli.run(['market', 'search', 'AAPL', '--json']), 0);
  assert.equal(cli.output, '');
  assert.equal(JSON.parse(cli.errors).error.code, 'expired');
});

test('transient login backpressure keeps the polling interval and never opens a browser in no-open mode', async () => {
  let polls = 0, opened = false, saved;
  const waits = [];
  const cli = harness(async (url, init) => {
    if (url.pathname.endsWith('/device')) {
      assert.deepEqual(JSON.parse(init.body), { scopes: ['watchlist:read', 'watchlist:write'] });
      return Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
    }
    polls++;
    return polls === 1 ? Response.json({ error: 'slow_down' }, { status: 429 }) : polls === 2 ? Response.json({ error: 'authorization_pending' }, { status: 428 }) : Response.json({ access_token: 't'.repeat(43), token_type: 'Bearer', scopes: ['watchlist:read', 'watchlist:write'] });
  }, { credentials: { load: async () => null, save: async (_origin, value) => { saved = value; } }, open: () => { opened = true; }, wait: async ms => { waits.push(ms); } });
  assert.equal(await cli.run(['login', '--no-open', '--json']), 0);
  assert.deepEqual(waits, [5000, 5000, 5000]);
  assert.equal(opened, false);
  assert.equal(saved, 't'.repeat(43));
});

test('denying or cancelling login never saves a credential or reports success', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let saved = false, polls = 0;
    const cli = harness(async url => {
      if (url.pathname.endsWith('/device')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'ABCDE-12345', verification_uri: `${origin}/cli.html?code=ABCDE-12345`, expires_in: 600, interval: 5 });
      polls++;
      return Response.json({ error: 'denied' }, { status: 403 });
    }, { credentials: { load: async () => null, save: async () => { saved = true; } }, signal: controller.signal, wait: async () => { if (cancel) { controller.abort(); controller.signal.throwIfAborted(); } } });
    assert.notEqual(await cli.run(['login', '--no-open', '--json']), 0);
    assert.equal(JSON.parse(cli.errors.trim().split('\n').at(-1)).error.code, cancel ? 'expired' : 'forbidden');
    assert.equal(cli.output, '');
    assert.equal(saved, false);
    assert.equal(polls, cancel ? 0 : 1);
  }
});

test('login does not replace a saved credential and logout cleans up an already revoked one', async () => {
  const existing = harness();
  assert.notEqual(await existing.run(['login', '--json']), 0);
  assert.equal(JSON.parse(existing.errors).error.code, 'already_authenticated');
  assert.equal(existing.calls.length, 0);
  assert.equal(existing.saved.get(origin), token);
  const revoked = harness(async () => new Response(null, { status: 401 }));
  assert.equal(await revoked.run(['logout', '--json']), 0);
  assert.equal(revoked.saved.has(origin), false);
  assert.deepEqual(JSON.parse(revoked.output), { revoked: true });
});

test('malformed and oversized API bodies fail without leaking body contents', async () => {
  for (const body of [`{\"secret\":\"${token}\"`, 'x'.repeat(65537)]) {
    const cli = harness(async () => new Response(body));
    assert.notEqual(await cli.run(['whoami', '--json']), 0);
    assert.equal(JSON.parse(cli.errors).error.code, 'unavailable');
    assert.equal(cli.output, '');
    assert.ok(!cli.errors.includes(token));
  }
});

test('process-only credentials are origin-bound and never persisted', async () => {
  const cli = harness(async (_url, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    return Response.json({ user: { id: 'user-one', name: 'First user' } });
  }, { env: { MOYU_SERVER: origin, MOYU_TOKEN: token } });
  cli.saved.clear();
  assert.equal(await cli.run(['whoami', '--json']), 0);
  assert.equal(cli.saved.size, 0);
  const other = harness(undefined, { env: { MOYU_SERVER: origin, MOYU_TOKEN: token } });
  other.saved.clear();
  assert.notEqual(await other.run(['--server', 'https://another.example.test', 'whoami', '--json']), 0);
  assert.equal(other.calls.length, 0);
});
