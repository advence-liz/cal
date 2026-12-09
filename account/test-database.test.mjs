import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = new URL('./test-database.mjs', import.meta.url).href;
const inspect = container => exec('docker', ['inspect', container], { timeout: 10000 });

test('owned PostgreSQL uses loopback and normal stop removes the container and handlers', { timeout: 60000 }, async () => {
  const { startTestDatabase } = await import(helper);
  const listeners = process.listenerCount('SIGTERM');
  const database = await startTestDatabase();
  try {
    assert.match(String(database.port), /^\d+$/);
    const [details] = JSON.parse((await inspect(database.container)).stdout);
    assert.equal(details.HostConfig.PortBindings['5432/tcp'][0].HostIp, '127.0.0.1');
    assert.equal(details.Config.Image, 'postgres:16');
    assert.equal(details.HostConfig.Binds, null);
  } finally { await Promise.all([database.stop(), database.stop()]); }
  await assert.rejects(inspect(database.container));
  assert.equal(process.listenerCount('SIGTERM'), listeners);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  for (const stage of ['startup', 'ready']) {
    test(`${signal} during ${stage} removes only the child runner’s PostgreSQL`, { timeout: 60000 }, async () => {
      const code = `import { startTestDatabase } from ${JSON.stringify(helper)}; const starting = startTestDatabase(); ${stage === 'startup' ? "starting.catch(() => {}); console.log('STARTING');" : 'const database = await starting; console.log(database.container);'} setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '', errors = '';
      child.stderr.on('data', chunk => { errors += chunk; });
      const exited = once(child, 'exit');
      const ready = new Promise(resolve => child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(); }));
      try {
        await Promise.race([ready, exited.then(() => { throw Error(`Runner exited before readiness: ${errors}`); })]);
        child.kill(signal);
        const [code, terminatingSignal] = await exited;
        assert.equal(terminatingSignal, null, errors);
        assert.equal(code, signal === 'SIGTERM' ? 143 : 130, errors);
        const { stdout } = await exec('docker', ['ps', '-a', '--filter', `name=cal-account-test-${child.pid}-`, '--format', '{{.Names}}'], { timeout: 10000 });
        assert.equal(stdout.trim(), '');
      } finally {
        if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await exited; }
      }
    });
  }
}
