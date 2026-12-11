import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildMinitool, packageMinitool } from './build-minitool.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('minitool ships one offline entry and no account, market, worker or external resources', async () => {
  const dest = await mkdtemp(join(tmpdir(), 'moyu-minitool-build-'));
  try {
    await buildMinitool(dest);
    const files = await readdir(dest);
    assert.deepEqual(files.sort(), ['app.js', 'icon.svg', 'index.html', 'license.json', 'lunar.js', 'styles.css']);
    const html = await readFile(join(dest, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /type="module"|<iframe|<form[^>]*action=|target=|https?:|on(?:click|load)=/i);
    assert.equal([...html.matchAll(/<script\b/g)].length, 2);
    assert.match(html, /connect-src 'none'/);
    assert.match(html, /<script src="\.\/lunar.js" defer><\/script>/);
    assert.match(html, /<script src="\.\/app.js" defer><\/script>/);
    const bundle = await readFile(join(dest, 'app.js'), 'utf8');
    assert.doesNotMatch(bundle, /\bfetch\s*\(|\bXMLHttpRequest\b|\beval\s*\(|new Function|serviceWorker|https?:\/\//);
    assert.match(await readFile(join(dest, 'license.json'), 'utf8'), /Permission is hereby granted/);
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test('upload ZIP has exactly the six root assets and passes archive integrity validation', async () => {
  const dest = await mkdtemp(join(tmpdir(), 'moyu-minitool-zip-'));
  const archive = join(dest, 'moyu-calendar.zip');
  const run = promisify(execFile);
  try {
    await packageMinitool(join(dest, 'package'), archive);
    const { stdout } = await run('unzip', ['-Z1', archive], { timeout: 10000 });
    assert.deepEqual(stdout.trim().split('\n').sort(), ['app.js', 'icon.svg', 'index.html', 'license.json', 'lunar.js', 'styles.css']);
    await run('unzip', ['-t', archive], { timeout: 10000 });
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});
