import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const docker = (args, timeout = 15000) => exec('docker', args, { timeout });

export async function startTestDatabase() {
  const container = `cal-account-test-${process.pid}-${randomUUID()}`;
  let guardian, stopping;
  const signals = new Map(['SIGINT', 'SIGTERM'].map((signal, index) => [signal, () => {
    void stop().then(() => process.exit(index ? 143 : 130), () => process.exit(index ? 143 : 130));
  }]));
  for (const [signal, handler] of signals) process.on(signal, handler);
  guardian = fork(fileURLToPath(import.meta.url), ['--guardian', container], { detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = new Promise(resolve => {
    guardian.once('exit', code => resolve(code));
    guardian.once('error', () => resolve(1));
  });
  const ready = new Promise((resolve, reject) => {
    guardian.on('message', message => {
      if (message.type === 'ready') resolve(message.port);
      if (message.type === 'error') reject(Error('Test PostgreSQL startup failed'));
    });
    guardian.once('error', () => reject(Error('Test database guardian failed')));
    guardian.once('exit', () => reject(Error('Test database stopped before readiness')));
  });
  function stop() {
    return stopping ??= (async () => {
      try {
        if (guardian.connected) guardian.send({ type: 'stop' }, () => {});
        if (await closed) throw Error('Test PostgreSQL cleanup failed');
      } finally {
        for (const [signal, handler] of signals) process.removeListener(signal, handler);
      }
    })();
  }
  try { return { container, port: await ready, stop }; }
  catch (error) { await stop(); throw error; }
}

async function guard(container) {
  let cancelled = false, stopping, startup;
  const send = message => { if (process.connected) process.send(message, () => {}); };
  const stop = () => stopping ??= (async () => {
    cancelled = true;
    await startup.catch(() => {});
    try { await docker(['rm', '-f', container]); }
    catch { process.exitCode = 1; }
    if (process.connected) process.disconnect();
  })();
  process.on('disconnect', () => { void stop(); });
  process.on('message', message => { if (message.type === 'stop') void stop(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });
  // A detached guardian survives runner-group cancellation; the in-container watchdog bounds even guardian loss.
  startup = (async () => {
    await docker(['run', '--rm', '-d', '--name', container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=cal_account_test', '-p', '127.0.0.1::5432', 'postgres:16', 'sh', '-c', '(sleep 300; kill -TERM 1) & exec docker-entrypoint.sh postgres'], 120000);
    if (cancelled) return;
    const { stdout } = await docker(['port', container, '5432/tcp']);
    await docker(['exec', container, 'sh', '-c', 'until pg_isready -h 127.0.0.1 -U postgres -d cal_account_test; do sleep 0.2; done'], 30000);
    if (!cancelled) send({ type: 'ready', port: Number(stdout.trim().split(':').at(-1)) });
  })();
  startup.catch(() => { send({ type: 'error' }); void stop(); });
  if (!process.connected) void stop();
}

if (process.argv[2] === '--guardian') await guard(process.argv[3]);
