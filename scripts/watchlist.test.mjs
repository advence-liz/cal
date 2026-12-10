import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWatchlist } from '../watchlist.js';
import { MAX_FAVORITES } from '../market-data.js';

const origin = 'https://calendar.example';
function fixture({ ids = ['gold'], user = null, saved = ['nasdaq'], failStorage = false } = {}) {
  const values = new Map([['cal:market-favorites', JSON.stringify(saved)]]);
  const calls = [];
  let failure;
  const model = createWatchlist({ origin,
    storage: { getItem: key => { if (failStorage) throw Error('blocked'); return values.get(key); }, setItem: (key, value) => { if (failStorage) throw Error('blocked'); values.set(key, value); } },
    request: async (path, body) => {
      calls.push({ path, body });
      if (failure) throw failure;
      if (path === 'account-config.json') return { origin };
      if (path === 'api/account') return { user };
      if (path === 'api/watchlist') return { ids };
      if (path === 'api/watchlist/item') { ids = body.selected ? [...new Set([...ids, body.id])] : ids.filter(id => id !== body.id); return { ids }; }
      if (path === 'api/watchlist/import') { ids = [...new Set([...ids, ...body.ids])]; return { ids }; }
      if (path === 'api/auth/sign-out') { user = null; return { success: true }; }
      if (path === 'api/auth/sign-in/social') return { url: 'https://github.com/login/oauth/authorize?state=test' };
      throw Error(`Unexpected request: ${path}`);
    },
  });
  return { model, calls, values, fail: status => { failure = Object.assign(Error('unavailable'), { status }); } };
}

test('guest preferences retain defaults and tolerate blocked or corrupt storage', async () => {
  const { model, values } = fixture();
  assert.deepEqual(model.ids, ['nasdaq']);
  await model.toggle('gold');
  assert.deepEqual(JSON.parse(values.get('cal:market-favorites')), ['nasdaq', 'gold']);
  assert.equal(await model.toggle('unknown'), false);
  const blocked = fixture({ failStorage: true }).model;
  assert.deepEqual(blocked.ids, ['shanghai', 'nasdaq', 'gold']);
  await blocked.toggle('gold');
  assert.deepEqual(blocked.ids, ['shanghai', 'nasdaq']);
  assert.deepEqual(createWatchlist({ origin, storage: { getItem: () => 'broken' } }).ids, ['shanghai', 'nasdaq', 'gold']);
});

test('sign-in loads cloud preferences without uploading or leaking them into guest storage', async () => {
  const { model, calls, values } = fixture({ user: { id: 'u1', name: 'Account one' } });
  await model.connect();
  assert.deepEqual(model.ids, ['gold']);
  assert.equal(model.user.id, 'u1');
  assert.ok(calls.every(call => !call.body));
  await model.toggle('silver');
  assert.deepEqual(new Set(model.ids), new Set(['gold', 'silver']));
  assert.deepEqual(JSON.parse(values.get('cal:market-favorites')), ['nasdaq']);
  await model.importLocal();
  assert.deepEqual(new Set(model.ids), new Set(['gold', 'silver', 'nasdaq']));
  await model.logout();
  assert.equal(model.user, null);
  assert.deepEqual(model.ids, ['nasdaq']);
});

test('GitHub avatars are retained in memory, updated on sync and cleared on sign-out', async () => {
  const user = { id: 'u1', name: 'Account one', image: 'https://avatars.githubusercontent.com/u/123?v=4' };
  const { model, values } = fixture({ user });
  await model.connect();
  assert.equal(model.user.image, user.image);
  user.image = 'https://avatars.githubusercontent.com/u/456?v=4';
  await model.connect();
  assert.equal(model.user.image, user.image);
  assert.equal([...values.values()].some(value => value.includes('avatars.githubusercontent.com')), false);
  await model.logout();
  assert.equal(model.user, null);
});

test('missing or untrusted avatars never block sign-in or load arbitrary image origins', async () => {
  for (const image of [undefined, null, '', 'not a URL', 'http://avatars.githubusercontent.com/u/123', 'https://avatars.githubusercontent.com.evil.example/u/123', 'https://untrusted.example/avatar.png', 'https://user:password@avatars.githubusercontent.com/u/123', 'data:image/svg+xml,<svg/>', 'javascript:alert(1)']) {
    const { model } = fixture({ user: { id: 'u1', name: 'Account one', image } });
    assert.equal(await model.connect(), true);
    assert.equal(model.user.image, null);
    assert.equal(model.ready, true);
  }
});

test('sync failure never claims a successful save, and expired sessions cannot write as another user', async () => {
  const { model, fail } = fixture({ user: { id: 'u1', name: 'Account one' } });
  await model.connect();
  fail(503);
  assert.equal(await model.toggle('silver'), false);
  assert.deepEqual(model.ids, ['gold']);
  assert.equal(model.status, 'error');
  fail(401);
  assert.equal(await model.toggle('silver'), false);
  assert.equal(model.user, null);
  assert.deepEqual(model.ids, ['nasdaq']);
  assert.equal(model.status, 'expired');
});

test('one pending request bounds concurrency and logout failure retains authenticated state', async () => {
  const { model, fail } = fixture({ user: { id: 'u1', name: 'Account one' } });
  await model.connect();
  const first = model.toggle('silver');
  assert.equal(model.busy, true);
  assert.equal(await model.toggle('wti'), false);
  await first;
  fail(503);
  assert.equal(await model.logout(), false);
  assert.equal(model.user.id, 'u1');
});

test('static mirrors only link to the canonical account origin, never rely on third-party cookies', async () => {
  const calls = [];
  const model = createWatchlist({ origin: 'https://static.example', request: async path => { calls.push(path); return { origin }; } });
  await model.connect();
  assert.deepEqual(calls, ['account-config.json']);
  assert.equal(model.accountOrigin, origin);
  assert.equal(model.status, 'local');
});

test('account discovery never blocks guest edits', async () => {
  let finish;
  const model = createWatchlist({ origin, request: () => new Promise(resolve => { finish = resolve; }) });
  const connecting = model.connect();
  assert.equal(model.busy, true);
  assert.equal(await model.toggle('silver'), true);
  assert.ok(model.ids.includes('silver'));
  finish({ origin: null });
  await connecting;
});

test('an authenticated account can sign out even when its watchlist cannot load', async () => {
  const calls = [];
  const model = createWatchlist({ origin, request: async (path, body) => {
    calls.push({ path, body });
    if (path === 'account-config.json') return { origin };
    if (path === 'api/account') return { user: { id: 'u1', name: 'Account one' } };
    if (path === 'api/auth/sign-out') return { success: true };
    throw Object.assign(Error('unavailable'), { status: 503 });
  } });
  assert.equal(await model.connect(), false);
  assert.equal(model.user?.id, 'u1');
  assert.equal(model.ready, false);
  assert.equal(await model.toggle('silver'), false);
  assert.equal(await model.logout(), true);
  assert.equal(model.user, null);
  assert.ok(calls.some(call => call.path === 'api/auth/sign-out'));
});

test('an explicitly empty guest list survives the OAuth handoff', async () => {
  const { model, calls } = fixture({ saved: [] });
  await model.connect();
  await model.login([]);
  const callback = new URL(calls.find(call => call.path === 'api/auth/sign-in/social').body.callbackURL);
  assert.equal(callback.searchParams.get('import'), '');
});

test('new securities survive guest reload, OAuth handoff, cloud sync and explicit import', async () => {
  const guest = fixture({saved:['usAAPL', 'gold', 'https://untrusted.test']});
  assert.deepEqual(guest.model.ids, ['usAAPL', 'gold']);
  assert.equal(await guest.model.toggle('hk00700'), true);
  assert.deepEqual(JSON.parse(guest.values.get('cal:market-favorites')), ['usAAPL', 'gold', 'hk00700']);
  await guest.model.connect();
  await guest.model.login();
  const callback = new URL(guest.calls.find(call => call.path === 'api/auth/sign-in/social').body.callbackURL);
  assert.equal(callback.searchParams.get('import'), 'usAAPL,gold,hk00700');
  const {model} = fixture({user:{id:'u1',name:'Account one'}, ids:['usQQQ'], saved:['sh600519']});
  assert.equal(await model.connect(), true);
  assert.deepEqual(model.ids, ['usQQQ']);
  await model.toggle('usAAPL');
  await model.importLocal();
  assert.deepEqual(model.ids, ['usQQQ', 'usAAPL', 'sh600519']);
  await model.logout();
  assert.deepEqual(model.ids, ['sh600519']);
});
test('favorite count is bounded without preventing removal or mutating storage on refusal', async () => {
  const ids = Array.from({length:MAX_FAVORITES}, (_, i) => `sh${600000+i}`);
  const {model, values} = fixture({saved:ids});
  assert.equal(await model.toggle('usAAPL'), false);
  assert.equal(model.status, 'limit');
  assert.deepEqual(JSON.parse(values.get('cal:market-favorites')), ids);
  assert.equal(await model.toggle(ids[0]), true);
  assert.equal(await model.toggle('usAAPL'), true);
  assert.equal(model.ids.length, MAX_FAVORITES);
});

test('malformed remote data and untrusted login redirects are rejected', async () => {
  const { model } = fixture({ user: { id: 'u1', name: 'Account one' }, ids: ['unknown'] });
  await model.connect();
  assert.equal(model.status, 'error');
  assert.equal(model.user.id, 'u1');
  assert.equal(model.ready, false);
  const malicious = createWatchlist({ origin, request: async path => path === 'account-config.json' ? { origin } : path === 'api/account' ? { user: null } : { url: 'https://untrusted.example/login' } });
  await malicious.connect();
  assert.equal(await malicious.login(), null);
  assert.equal(malicious.status, 'error');
});
