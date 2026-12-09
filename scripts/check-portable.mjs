import { spawn } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function isolatedEnv(dir, source = process.env) {
  return {
    PATH: source.PATH,
    HOME: join(dir, 'home'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_DATA_HOME: join(dir, 'data'),
    TMPDIR: join(dir, 'tmp'), TMP: join(dir, 'tmp'), TEMP: join(dir, 'tmp'),
    PUPPETEER_CACHE_DIR: join(dir, 'browser-cache'),
    npm_config_cache: join(dir, 'npm-cache'),
    npm_config_userconfig: join(dir, 'empty-user.npmrc'),
    npm_config_globalconfig: join(dir, 'empty-global.npmrc'),
    npm_config_registry: 'https://registry.npmjs.org',
    LANG: 'en_US.UTF-8', TZ: 'UTC',
  };
}

export async function localDockerHost(run = runCommand, source = process.env, signal) {
  const host = source.DOCKER_HOST && !source.DOCKER_CONTEXT ? source.DOCKER_HOST : (await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { quiet: true, signal })).trim();
  if (!host.startsWith('unix:///')) throw Error('Portable tests require a local Docker Unix socket');
  return host;
}

function within(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel);
}

function snapshotAllowed(path) {
  const parts = path.split('/');
  if (parts.some(part => /^(?:\.env(?:\..*)?|\.git|node_modules|dist|\.npmrc|.*\.(?:pem|key)|credentials.*|secrets?(?:\..*)?)$/iu.test(part))) return false;
  return !parts[0].startsWith('.') || ['.agents/skills/', '.claude/skills/', '.github/'].some(prefix => path.startsWith(prefix));
}

export async function copySnapshot(source, target, paths, { signal } = {}) {
  signal?.throwIfAborted();
  const canonical = await realpath(source);
  const selected = new Set(paths);
  for (const path of selected) {
    signal?.throwIfAborted();
    const from = resolve(source, path), to = resolve(target, path);
    if (!within(source, from) || !within(target, to)) throw Error(`Snapshot path escape: ${path}`);
    if (!snapshotAllowed(path)) continue;
    const resolved = await realpath(from);
    if (!within(canonical, resolved)) throw Error(`Snapshot link outside repository: ${path}`);
    const resolvedPath = relative(canonical, resolved).split('\\').join('/');
    if (!snapshotAllowed(resolvedPath)) throw Error(`Snapshot resolves to excluded path: ${path}`);
    const stat = await lstat(from);
    if (!selected.has(resolvedPath) && !(stat.isSymbolicLink() && paths.some(candidate => candidate.startsWith(`${resolvedPath}/`)))) throw Error(`Snapshot resolves to untracked content: ${path}`);
    signal?.throwIfAborted();
    await mkdir(dirname(to), { recursive: true });
    if (stat.isSymbolicLink()) {
      const link = await readlink(from);
      if (isAbsolute(link) || !within(target, resolve(dirname(to), link))) throw Error(`Snapshot link escape: ${path}`);
      await symlink(link, to);
    } else if (stat.isFile()) {
      await copyFile(from, to);
    } else {
      throw Error(`Snapshot expects files, not directories: ${path}`);
    }
    signal?.throwIfAborted();
  }
}

export async function inventory(root, env, signal) {
  const output = await runCommand('git', ['ls-files', '-z', '--cached'], { cwd: root, env, quiet: true, signal });
  return output.split('\0').filter(Boolean);
}

export function runCommand(command, args, { cwd, env, signal, timeoutMs = 120_000, quiet = false, onStdout } = {}) {
  if (signal?.aborted) return Promise.reject(Error(`${command}: aborted`));
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let failure, output = '', killTimer, settled = false, outputBytes = 0;
    const kill = sig => {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      kill('SIGKILL');
      if (error) {
        child.stdout.destroy(); child.stderr.destroy();
        reject(error);
      } else resolveRun(output);
    };
    const cancel = reason => {
      if (failure || settled) return;
      failure = Error(`${command}: ${reason}`);
      kill('SIGTERM');
      // Detached descendants can hold pipes open after the owned process group exits.
      killTimer = setTimeout(() => finish(failure), 2000);
    };
    const abort = () => cancel('aborted');
    const timer = setTimeout(() => cancel('timeout'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    const receive = (chunk, stdout) => {
      outputBytes += chunk.length;
      if (outputBytes > 1_048_576) { cancel('output limit exceeded'); return; }
      if (stdout) {
        output += chunk.toString();
        onStdout?.(chunk.toString());
      }
      if (!quiet) (stdout ? process.stdout : process.stderr).write(chunk);
    };
    child.stdout.on('data', chunk => receive(chunk, true));
    child.stderr.on('data', chunk => receive(chunk, false));
    child.on('error', finish);
    child.on('close', (code, sig) => finish(failure || (code !== 0 ? Error(`${command}: exit ${code ?? sig}`) : undefined)));
  });
}

export async function startPreview(cwd, env, { port = 0, signal } = {}) {
  const controller = new AbortController();
  let ready, buffer = '';
  const started = new Promise(resolveStart => { ready = resolveStart; });
  const done = runCommand('python3', ['-I', '-u', '-m', 'http.server', String(port), '--bind', '127.0.0.1'], {
    cwd, env, quiet: true, timeoutMs: 900_000,
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    onStdout: chunk => {
      buffer = (buffer + chunk).slice(-1024);
      const match = buffer.match(/port (\d+)/u);
      if (match) ready(`http://127.0.0.1:${match[1]}`);
    },
  });
  const stop = async () => { controller.abort(); await done.catch(() => {}); };
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const url = await Promise.race([started, done.then(() => { throw Error('Preview exited before startup'); })]);
    return { url, stop, done };
  } catch (error) {
    await stop();
    throw error;
  } finally { clearTimeout(timer); }
}

async function rehearse() {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw Error('Use Node.js 24.x');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'cal-portable-'));
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort); process.on('SIGTERM', abort);
  const deadline = setTimeout(abort, 900_000);
  let preview, browserTests;
  try {
    const env = isolatedEnv(dir), cwd = join(dir, 'checkout');
    env.DOCKER_HOST = await localDockerHost(runCommand, process.env, controller.signal);
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'TMPDIR']) await mkdir(env[key], { recursive: true });
    const paths = await inventory(root, env, controller.signal);
    // Include this entry point while it is still an untracked local change.
    paths.push('scripts/check-portable.mjs');
    await copySnapshot(root, cwd, paths, { signal: controller.signal });
    console.log(`Portable rehearsal: ${process.platform}/${process.arch}, Node ${process.version}`);
    console.log(`Isolated checkout: ${cwd}`);
    const run = (command, args, options = {}) => runCommand(command, args, { cwd, env, signal: controller.signal, ...options });
    await run('python3', ['--version']);
    await run('npm', ['--version']);
    await run('npm', ['ci'], { timeoutMs: 300_000 });
    await run('npm', ['exec', '--', 'puppeteer', 'browsers', 'install', 'chrome'], { timeoutMs: 300_000 });
    await run('npm', ['ci', '--prefix', 'mcp'], { timeoutMs: 300_000 });
    await run('npm', ['run', 'check:context']);
    await run(process.execPath, ['--test', 'scripts/build-static.test.mjs', 'scripts/market-data.test.mjs']);
    await run('npm', ['test', '--prefix', 'mcp']);
    await run('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-s', 'scripts', '-p', 'test_vendor_holidays_intl.py']);
    await run(process.execPath, ['scripts/build-static.mjs']);
    preview = await startPreview(cwd, env, { signal: controller.signal });
    console.log(`Preview: ${preview.url}`);
    browserTests = run('npm', ['test'], { env: { ...env, TEST_PORT: new URL(preview.url).port } });
    await Promise.race([
      browserTests,
      preview.done.then(() => { throw Error('Preview exited during browser tests'); }),
    ]);
    console.log('PASS: isolated installation, context contracts, build, browser interactions and local MCP tests.');
    console.log('NOT VERIFIED: actual agent loading, model skill selection, remote required checks, other operating systems, live market providers.');
  } finally {
    controller.abort();
    try {
      await preview?.stop();
      await browserTests?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
      console.log('Removed rehearsal checkout, HOME and caches.');
    } finally {
      clearTimeout(deadline);
      process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length > 2) {
    console.error('Usage: node scripts/check-portable.mjs (installs locked dependencies into temporary isolated directories)');
    process.exitCode = 1;
  } else {
    await rehearse().catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
