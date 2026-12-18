import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, lstat, realpath, readlink } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, join } from 'node:path';
import { mkdtemp, mkdir, writeFile, symlink, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const names = ['cal-setup', 'cal-development', 'cal-release', 'cal-maintenance', 'cal-cli'];
const read = path => readFile(resolve(root, path), 'utf8');
const bodies = names.map(name => `.agents/skills/${name}/SKILL.md`);

test('project entry routes to complete repository-owned skills', async () => {
  const entry = await read('CLAUDE.md');
  assert.ok(entry.split('\n').length <= 80, 'Keep the always-loaded entry small');
  for (const [index, path] of bodies.entries()) {
    assert.ok(entry.includes(path), `Missing route: ${path}`);
    const body = await read(path);
    assert.match(body, new RegExp(`^---\\nname: ${names[index]}\\n`, 'u'));
    const description = body.match(/^description: (.+)$/mu)?.[1];
    assert.ok(description && description.trim().split(/\s+/u).length <= 15, path);
    assert.ok(body.split('\n').length > 20 && !body.includes('status: stub'), path);
  }
});

test('Claude skill aliases are relative links to repository-owned bodies', async () => {
  for (const [index, name] of names.entries()) {
    const alias = resolve(root, `.claude/skills/${name}`);
    assert.ok((await lstat(alias)).isSymbolicLink(), name);
    assert.equal(await readlink(alias), `../../.agents/skills/${name}`, name);
    assert.equal(await realpath(alias), await realpath(resolve(root, dirname(bodies[index]))));
  }
});

test('portable instructions have no machine-specific paths and local links resolve', async () => {
  const canonicalRoot = await realpath(root);
  for (const path of ['CLAUDE.md', ...bodies]) {
    const text = await read(path);
    assert.doesNotMatch(text, /\/Users\/|\/home\/[^\s/]+\/|\/private\/tmp\/|\/tmp\/|[A-Z]:\\Users\\|~\/\.claude/u, path);
    for (const match of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
      const link = match[1];
      if (/^[a-z][a-z\d+.-]*:/iu.test(link) || link.startsWith('#')) continue;
      const target = resolve(root, dirname(path), decodeURIComponent(link.split('#')[0]));
      const within = relative(root, target);
      assert.ok(!within.startsWith('..') && !isAbsolute(within), `${path}: ${link}`);
      const resolvedWithin = relative(canonicalRoot, await realpath(target));
      assert.ok(!resolvedWithin.startsWith('..') && !isAbsolute(resolvedWithin), `${path}: ${link}`);
    }
  }
  assert.match(await read('README.md'), /\.agents\/skills\/cal-setup\/SKILL\.md/u);
});

test('maintenance workflows use the supported runtime and locked browser dependencies', async () => {
  for (const name of ['holiday-vendor', 'vendor-lunar-update', 'yiji-sync']) {
    const workflow = await read(`.github/workflows/${name}.yml`);
    assert.match(workflow, /node-version: 24\b/u, name);
    assert.ok(workflow.includes('npm ci'), `${name} must install its locked test dependencies`);
    assert.doesNotMatch(workflow, /npm install\b/u, name);
  }
});

test('portable rehearsal is discoverable without claiming agent or permission evidence', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.scripts['check:portable'], 'node scripts/check-portable.mjs');
  const setup = await read(bodies[0]);
  assert.match(setup, /npm run check:portable/u);
  for (const boundary of ['结构契约', '实际加载', '模型行为', 'required checks', '未验']) {
    assert.ok(setup.includes(boundary), boundary);
  }
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cal-portable-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const portable = () => import('./check-portable.mjs');

test('rehearsal environment does not inherit credentials or personal configuration', async () => {
  const { isolatedEnv } = await portable();
  const env = isolatedEnv('/isolated', { PATH: '/bin', ANTHROPIC_API_KEY: 'not-a-key', NODE_OPTIONS: '--bad-option', npm_config_registry: 'https://invalid.test' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/isolated/home');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.npm_config_registry, 'https://registry.npmjs.org');
  assert.ok(env.PUPPETEER_CACHE_DIR.startsWith('/isolated/'));
  assert.ok(env.npm_config_userconfig.startsWith('/isolated/'));
  assert.equal(isolatedEnv('/isolated', { GIT_INDEX_FILE: '/invalid-index' }).GIT_INDEX_FILE, undefined);
});

test('portable Docker discovery forwards only a local endpoint, not personal config', async () => {
  const { localDockerHost } = await portable();
  const calls = [];
  assert.equal(await localDockerHost(async (command, args) => { calls.push({ command, args }); return 'unix:///local/docker.sock\n'; }, {}), 'unix:///local/docker.sock');
  assert.deepEqual(calls, [{ command: 'docker', args: ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'] }]);
  assert.equal(await localDockerHost(() => { throw Error('unexpected discovery'); }, { DOCKER_HOST: 'unix:///custom/docker.sock' }), 'unix:///custom/docker.sock');
  await assert.rejects(localDockerHost(async () => 'tcp://remote.example:2376', {}), /local Docker/u);
  await assert.rejects(localDockerHost(async () => '', { DOCKER_HOST: 'ssh://remote.example' }), /local Docker/u);
});

test('Git inventory ignores caller index overrides', async t => {
  const { inventory, isolatedEnv, runCommand } = await portable();
  const dir = await fixture(t), repo = join(dir, 'repo');
  const env = isolatedEnv(dir, { ...process.env, GIT_INDEX_FILE: join(dir, 'missing-index') });
  await mkdir(repo);
  await writeFile(join(repo, 'package.json'), '{}');
  await runCommand('git', ['init', '--quiet', repo], { env, quiet: true });
  await runCommand('git', ['add', 'package.json'], { cwd: repo, env, quiet: true });
  assert.deepEqual(await inventory(repo, env), ['package.json']);
});

test('snapshot preserves in-repository aliases but excludes dotenv and agent settings', async t => {
  const { copySnapshot } = await portable();
  const dir = await fixture(t), source = join(dir, 'source'), target = join(dir, 'target');
  await mkdir(join(source, '.agents/skills/example'), { recursive: true });
  await mkdir(join(source, '.claude/skills'), { recursive: true });
  await writeFile(join(source, '.agents/skills/example/SKILL.md'), 'example');
  await symlink('../../.agents/skills/example', join(source, '.claude/skills/example'));
  await writeFile(join(source, '.env'), 'not a credential');
  await writeFile(join(source, '.claude/settings.local.json'), '{}');
  await copySnapshot(source, target, ['.agents/skills/example/SKILL.md', '.claude/skills/example', '.env', '.claude/settings.local.json']);
  assert.equal(await readFile(join(target, '.claude/skills/example/SKILL.md'), 'utf8'), 'example');
  await assert.rejects(access(join(target, '.env')));
  await assert.rejects(access(join(target, '.claude/settings.local.json')));
  await symlink('../outside', join(source, 'escape'));
  await writeFile(join(dir, 'outside'), 'outside');
  await assert.rejects(copySnapshot(source, target, ['escape']), /outside|escape/u);
  await assert.rejects(copySnapshot(source, target, ['../outside']), /outside|escape/u);
  await mkdir(join(source, 'secrets'));
  await writeFile(join(source, 'secrets/fixture.js'), 'excluded fixture');
  await symlink('secrets', join(source, 'alias'));
  await assert.rejects(copySnapshot(source, target, ['alias/fixture.js']), /excluded/u);
  await assert.rejects(access(join(target, 'alias/fixture.js')));
  await mkdir(join(source, 'untracked'));
  await writeFile(join(source, 'untracked/fixture.js'), 'untracked fixture');
  await symlink('untracked', join(source, 'public-alias'));
  await assert.rejects(copySnapshot(source, target, ['public-alias/fixture.js']), /untracked/u);
  await assert.rejects(copySnapshot(source, target, ['.agents/skills/example/SKILL.md'], { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('successful commands terminate leftover processes in their owned group', async t => {
  const { runCommand } = await portable();
  const code = `const cp = require('node:child_process'); const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'cal-portable-success-fixture'], {stdio:'ignore'}); child.unref(); console.log(child.pid);`;
  const pid = Number((await runCommand(process.execPath, ['-e', code], { quiet: true })).trim());
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } });
  const state = await runCommand('ps', ['-o', 'stat=', '-p', String(pid)], { quiet: true }).catch(error => {
    assert.match(error.message, /exit 1/u);
    return '';
  });
  assert.match(state.trim(), /^(?:Z.*)?$/u);
});

test('cancellation settles even when a detached descendant holds inherited pipes', { timeout: 6000 }, async t => {
  const { runCommand } = await portable();
  const controller = new AbortController();
  let descendant;
  const code = `const cp = require('node:child_process'); const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'cal-portable-pipe-fixture'], {detached:true,stdio:['ignore',1,2]}); console.log(child.pid); setInterval(() => {}, 1000);`;
  const result = runCommand(process.execPath, ['-e', code], {
    quiet: true, signal: controller.signal,
    onStdout: chunk => { descendant = Number(chunk.trim()); controller.abort(); },
  });
  t.after(async () => {
    if (descendant) { try { process.kill(descendant, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await result.catch(() => {});
  });
  const outcome = await Promise.race([
    result.then(() => 'resolved', error => error.message),
    new Promise(resolveTimeout => { const timer = setTimeout(() => resolveTimeout('unbounded'), 3500); t.after(() => clearTimeout(timer)); }),
  ]);
  assert.match(outcome, /aborted/u);
});

test('commands propagate startup errors, failures, timeouts and cancellation', async () => {
  const { runCommand } = await portable();
  await assert.rejects(runCommand('cal-no-such-command', [], { quiet: true }), /ENOENT/u);
  await assert.rejects(runCommand(process.execPath, ['-e', 'process.exit(7)'], { quiet: true }), /exit 7/u);
  await assert.rejects(runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 100, quiet: true }), /timeout/u);
  await assert.rejects(runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: AbortSignal.timeout(100), quiet: true }), /aborted/u);
});

test('preview uses an allocated loopback port, cleans up, and leaves an occupied port alone', async t => {
  const { startPreview } = await portable();
  const dir = await fixture(t);
  await writeFile(join(dir, 'tests.html'), 'local fixture');
  const preview = await startPreview(dir, process.env);
  t.after(() => preview.stop());
  assert.equal(await (await fetch(`${preview.url}/tests.html`)).text(), 'local fixture');
  await preview.stop();
  await assert.rejects(fetch(preview.url));
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  await assert.rejects(startPreview(dir, process.env, { port: occupied.address().port }), /exit 1/u);
  assert.equal(occupied.listening, true);
  await assert.rejects(startPreview(dir, process.env, { signal: AbortSignal.abort() }), /aborted/u);
});

test('Render uses one calendar backend for MCP and optional accounts', async () => {
  const blueprint = await read('render.yaml');
  assert.equal((blueprint.match(/runtime: node/gu) ?? []).length, 1);
  assert.equal((blueprint.match(/autoDeployTrigger: commit/gu) ?? []).length, 1, 'Static site deploys on commit');
  assert.equal((blueprint.match(/autoDeployTrigger: checksPass/gu) ?? []).length, 1, 'Backend keeps checksPass');
  assert.match(blueprint, /name: moyu-calendar\n(?:.*\n)*?\s+autoDeployTrigger: commit/u);
  assert.match(blueprint, /name: moyu-calendar-mcp\n(?:.*\n)*?\s+autoDeployTrigger: checksPass/u);
  assert.match(blueprint, /buildCommand: npm ci --omit=dev\n/u);
  assert.doesNotMatch(blueprint, /npm ci --omit=dev && node scripts\/build-static/u);
  assert.match(blueprint, /source: \/api\/\*\s+destination: https:\/\/moyu-calendar-mcp\.onrender\.com\/api\/\*/u);
  assert.match(blueprint, /key: CAL_WEB_ORIGIN\s+value: https:\/\/moyu-calendar\.onrender\.com/u);
  assert.match(blueprint, /startCommand: npm start/u);
  const pkg = JSON.parse(await read('package.json'));
  assert.deepEqual(pkg.workspaces, ['mcp']);
  assert.equal(pkg.scripts.start, 'node server.mjs');
});

test('context checks run through npm and CI', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.scripts['check:context'], 'node --test scripts/project-context.test.mjs');
  assert.ok((await read('.github/workflows/test.yml')).includes('scripts/project-context.test.mjs'));
});
