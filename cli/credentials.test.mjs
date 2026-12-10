import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createCredentials } from './credentials.mjs';

const origin = 'https://calendar.example.test';
const token = 'moyu_test_fixture_not_a_real_credential';
const service = `moyu-calendar-${createHash('sha256').update(origin).digest('hex')}`;
function fakeProcess({ code = 0, output = '', stderr = '', error, inputError, neverClose = false, exitBeforeOutput = false } = {}) {
  const calls = [];
  function spawn(command, args, options) {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const call = { command, args, options, input: '', kills: [] }; calls.push(call);
    child.kill = signal => { call.kills.push(signal); return true; };
    child.stdin.on('data', chunk => { call.input += chunk; });
    child.stdin.on('finish', () => queueMicrotask(() => {
      if (error) return child.emit('error', error);
      if (inputError) return child.stdin.emit('error', inputError);
      if (exitBeforeOutput) child.emit('exit', code, null);
      child.stdout.write(output); child.stderr.write(stderr);
      if (!neverClose) { if (!exitBeforeOutput) child.emit('exit', code, null); child.emit('close', code, null); }
    }));
    return child;
  }
  return { spawn, calls };
}
const unavailable = error => error.code === 'credential_store_unavailable' && !error.message.includes(token);

test('macOS saves the credential only in stdin using one non-verbose security command', async () => {
  const fake = fakeProcess();
  await createCredentials({ platform: 'darwin', spawn: fake.spawn }).save(origin, token);
  const [call] = fake.calls;
  assert.equal(call.command, 'security'); assert.deepEqual(call.args, ['-i']);
  assert.equal(call.options.shell, false); assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(call.input, `add-generic-password -U -a cli -s ${service} -w ${token}\n`);
  assert.ok(!JSON.stringify(call.args).includes(token));
  assert.equal(call.input.split('\n').length, 2);
});

test('macOS lookup waits for close to collect output after exit and trims only final newlines', async () => {
  const fake = fakeProcess({ output: `${token}\r\n`, exitBeforeOutput: true });
  assert.equal(await createCredentials({ platform: 'darwin', spawn: fake.spawn }).load(origin), token);
  assert.equal(fake.calls[0].input, `find-generic-password -a cli -s ${service} -w\n`);
  for (const output of [` ${token}\n`, `${token} \n`, `${token}\nextra`]) {
    const invalid = fakeProcess({ output });
    await assert.rejects(createCredentials({ platform: 'darwin', spawn: invalid.spawn }).load(origin), unavailable);
  }
});

test('macOS missing entries return null but locked or failed lookups remain errors', async () => {
  const absent = fakeProcess({ code: 44 });
  assert.equal(await createCredentials({ platform: 'darwin', spawn: absent.spawn }).load(origin), null);
  for (const code of [1, 36, 128, null]) {
    const fake = fakeProcess({ code, stderr: token });
    await assert.rejects(createCredentials({ platform: 'darwin', spawn: fake.spawn }).load(origin), unavailable);
  }
  const empty = fakeProcess();
  await assert.rejects(createCredentials({ platform: 'darwin', spawn: empty.spawn }).load(origin), unavailable);
});

test('macOS removal is origin-specific and uses a separate single-command process', async () => {
  const fake = fakeProcess(); const credentials = createCredentials({ platform: 'darwin', spawn: fake.spawn });
  await credentials.remove(origin); await credentials.remove('https://other.example.test');
  assert.equal(fake.calls[0].input, `delete-generic-password -a cli -s ${service}\n`);
  assert.notEqual(fake.calls[0].input, fake.calls[1].input);
  assert.equal(fake.calls.length, 2);
});

test('Linux stores raw stdin without a newline and uses exact attributes for lookup and clearing', async () => {
  const fake = fakeProcess({ output: `${token}\n` }); const credentials = createCredentials({ platform: 'linux', spawn: fake.spawn });
  await credentials.save(origin, token); assert.equal(await credentials.load(origin), token); await credentials.remove(origin);
  assert.deepEqual(fake.calls.map(call => call.command), ['secret-tool', 'secret-tool', 'secret-tool']);
  assert.deepEqual(fake.calls[0].args, ['store', '--label', 'Moyu Calendar CLI', 'service', service, 'account', 'cli']);
  assert.equal(fake.calls[0].input, token);
  assert.deepEqual(fake.calls[1].args, ['lookup', 'service', service, 'account', 'cli']);
  assert.deepEqual(fake.calls[2].args, ['clear', 'service', service, 'account', 'cli']);
  assert.equal(fake.calls[1].input, ''); assert.equal(fake.calls[2].input, '');
  for (const call of fake.calls) { assert.equal(call.options.shell, false); assert.ok(!JSON.stringify(call.args).includes(token)); }
  const absent = fakeProcess({ code: 1 });
  assert.equal(await createCredentials({ platform: 'linux', spawn: absent.spawn }).load(origin), null);
  await assert.rejects(createCredentials({ platform: 'linux', spawn: absent.spawn }).save(origin, token), unavailable);
});

test('unsupported platforms, missing tools, subprocess errors and stdin errors are safe failures', async () => {
  const fake = fakeProcess(); const unsupported = createCredentials({ platform: 'win32', spawn: fake.spawn });
  for (const operation of [() => unsupported.load(origin), () => unsupported.save(origin, token), () => unsupported.remove(origin)]) await assert.rejects(operation(), unavailable);
  assert.equal(fake.calls.length, 0);
  for (const config of [{ error: Error(token) }, { inputError: Error(token) }, { code: 2, stderr: token }]) {
    const failing = fakeProcess(config);
    await assert.rejects(createCredentials({ platform: 'darwin', spawn: failing.spawn }).save(origin, token), unavailable);
  }
  await assert.rejects(createCredentials({ platform: 'linux', spawn() { throw Error(token); } }).load(origin), unavailable);
});

test('tokens reject argument injection and invalid lengths before spawning anything', async () => {
  const fake = fakeProcess(); const credentials = createCredentials({ platform: 'darwin', spawn: fake.spawn });
  for (const invalid of ['', 'a'.repeat(31), 'a'.repeat(129), `${token}\nhelp`, `${token}\r`, `${token}\0`, `${token}"`, `${token}\\`, undefined]) await assert.rejects(credentials.save(origin, invalid), unavailable);
  assert.equal(fake.calls.length, 0);
  for (const valid of ['a'.repeat(32), 'a'.repeat(128), 'a_-'.repeat(12)]) await credentials.save(origin, valid);
  assert.equal(fake.calls.length, 3);
});

test('oversized output stops only the owned child and never returns its contents', async () => {
  const fake = fakeProcess({ output: token.repeat(150), neverClose: true });
  await assert.rejects(createCredentials({ platform: 'darwin', spawn: fake.spawn }).load(origin), unavailable);
  assert.deepEqual(fake.calls[0].kills, ['SIGKILL']);
});

test('a stuck credential tool is killed after twenty seconds', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fakeProcess({ neverClose: true });
  const pending = createCredentials({ platform: 'darwin', spawn: fake.spawn }).load(origin);
  const rejected = assert.rejects(pending, unavailable);
  context.mock.timers.tick(19999); assert.deepEqual(fake.calls[0].kills, []);
  context.mock.timers.tick(1); await rejected;
  assert.deepEqual(fake.calls[0].kills, ['SIGKILL']);
});
