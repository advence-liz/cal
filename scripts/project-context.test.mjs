import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, lstat, realpath, readlink } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const names = ['cal-setup', 'cal-development', 'cal-release', 'cal-maintenance'];
const read = path => readFile(resolve(root, path), 'utf8');
const bodies = names.map(name => `.agents/skills/${name}/SKILL.md`);

test('project entry routes to four complete repository-owned skills', async () => {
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

test('context checks run through npm and CI', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.scripts['check:context'], 'node --test scripts/project-context.test.mjs');
  assert.ok((await read('.github/workflows/test.yml')).includes('scripts/project-context.test.mjs'));
});
