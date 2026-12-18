import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildStatic } from './build-static.mjs';

test('static output preserves the existing PWA without publishing backend code or tests', async () => {
  const dest = await mkdtemp(join(tmpdir(), 'moyu-static-'));
  try {
    await buildStatic(dest);
    for (const path of ['index.html', 'guide.html', 'guide.js', 'app.js', 'currency.js', 'styles.css', 'manifest.json', 'service-worker.js', 'vendor/lunar.js']) {
      assert.ok((await stat(join(dest, path))).isFile(), path);
    }
    assert.ok((await readFile(join(dest, 'service-worker.js'), 'utf8')).includes("'./currency.js'"), 'currency.js is precached');
    const home = await readFile(join(dest, 'index.html'), 'utf8');
    assert.match(home, /href="market\.html"/);
    const marketAssets = ['market.html', 'market.js', 'market-discovery.js', 'market-data.js', 'market.css', 'watchlist.js'];
    assert.ok((await stat(join(dest, 'account-config.json'))).isFile());
    assert.deepEqual(JSON.parse(await readFile(join(dest, 'account-config.json'), 'utf8')), { origin: 'https://moyu-calendar.onrender.com' });
    for (const path of marketAssets) assert.ok((await stat(join(dest, path))).isFile(), path);
    const shellSource = await readFile(join(dest, 'service-worker.js'), 'utf8');
    for (const path of marketAssets) assert.ok(shellSource.includes(`'./${path}'`), path);
    for (const path of ['cli.html', 'cli-approval.js', 'cli.css']) {
      assert.ok((await stat(join(dest, path))).isFile(), path);
      assert.ok(shellSource.includes(`'./${path}'`), path);
    }
    assert.match(home, /href="guide\.html"[^>]*data-i18n="guideLink"/);
    const guide = await readFile(join(dest, 'guide.html'), 'utf8');
    const market = await readFile(join(dest, 'market.html'), 'utf8');
    assert.equal((home.match(/href="https:\/\/github\.com\/advence-liz\/cal"/g) || []).length, 1, 'Home must contain one repository entry');
    assert.match(home, /<footer\b[^>]*>[\s\S]*?<a class="footer-star" href="https:\/\/github\.com\/advence-liz\/cal" target="_blank" rel="noopener noreferrer"/);
    assert.ok(!home.includes('class="friend-feature"'), 'Home has no first-screen promotional strip');
    for (const [path, html] of [['guide.html', guide], ['market.html', market]]) {
      assert.match(html, /<footer\b[^>]*>[\s\S]*?<a href="https:\/\/github\.com\/advence-liz\/cal" target="_blank" rel="noopener noreferrer">GitHub<\/a>[\s\S]*?<\/footer>/, `${path} must keep its existing footer repository link`);
    }
    for (const [path, html] of [['index.html', home], ['market.html', market]]) {
      const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
      assert.match(policy, /(?:^|;\s*)img-src 'self' https:\/\/avatars\.githubusercontent\.com(?:;|$)/, `${path} must allow only same-origin images and official GitHub avatars`);
      assert.match(policy, /(?:^|;\s*)default-src 'self'(?:;|$)/);
      if (path === 'market.html') assert.match(html, /<header\b[^>]*class="[^"]*topbar[^"]*"[^>]*>[\s\S]*?<a\b[^>]*href="https:\/\/github\.com\/advence-liz\/cal"[^>]*>GitHub<\/a>[\s\S]*?<\/header>/, 'Market keeps its original top navigation repository entry');
    }
    assert.match(guide, /href="\.\/"/);
    assert.match(guide, /id="site"/);
    assert.match(guide, /id="mcp"/);
    assert.match(home, /data-region="SA"[^>]*>沙特阿拉伯（金融业）<\/button>/);
    const docs = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    for (const text of [docs, guide]) assert.match(text, /按沙特阿拉伯金融业的假期安排，2026 年 9 月 24 日到 27 日有几个工作日/);
    const mcpUrls = text => [...new Set(text.match(/https:\/\/[^/\s`"<]+\/mcp\b/g) ?? [])];
    const renderMcp = 'https://moyu-calendar-mcp.onrender.com/mcp';
    assert.deepEqual(mcpUrls(docs), [renderMcp], 'README must advertise only the Render MCP endpoint');
    assert.deepEqual(mcpUrls(guide), [renderMcp], 'Guide must advertise only the Render MCP endpoint');
    assert.ok(guide.includes(`<code id="primaryMcp">${renderMcp}</code>`), 'The copy button must target the Render endpoint');
    const shell = await readFile(join(dest, 'service-worker.js'), 'utf8');
    assert.ok(shell.includes("'./guide.html'") && shell.includes("'./guide.js'"), 'Guide must be available offline');
    for (const [, path] of shell.matchAll(/'\.\/([^']+)'/g)) assert.ok((await stat(join(dest, path))).isFile(), path);
    for (const file of ['holidays-2027.json', 'holidays-au.json', 'holidays-sa.json']) {
      assert.ok((await stat(join(dest, 'data', file))).isFile(), file);
    }
    const files = await readdir(dest);
    for (const path of ['mcp', 'account', 'cli', 'server.mjs', 'server.test.mjs', '.env', '.git', '.github', 'scripts', 'tests.html', 'package.json', 'package-lock.json', 'workday.test.js']) {
      assert.ok(!files.includes(path), path);
    }
  } finally { await rm(dest, { recursive: true }); }
});

test('public pages advertise canonical URLs and share metadata without indexing authorization', async () => {
  const primary = 'https://advence-liz.github.io/cal/';
  for (const [path, relative] of [['index.html', ''], ['guide.html', 'guide.html'], ['market.html', 'market.html']]) {
    const html = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.ok(html.includes(`<link rel="canonical" href="${primary}${relative}">`), `${path}: primary canonical`);
    assert.ok(html.includes(`<meta property="og:url" content="${primary}${relative}">`), `${path}: share URL`);
    assert.ok(html.includes(`<meta property="og:image" content="${primary}icon-512.png">`), `${path}: absolute image`);
    assert.match(html, /<meta property="og:title" content="[^"]+">/);
    assert.match(html, /<meta property="og:description" content="[^"]+">/);
    assert.match(html, /<meta name="twitter:card" content="summary">/);
  }
  const home = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const application = JSON.parse(home.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(application['@type'], 'WebApplication');
  assert.equal(application.url, primary);
  assert.equal(application.aggregateRating, undefined);
  const consent = await readFile(new URL('../cli.html', import.meta.url), 'utf8');
  assert.match(consent, /<meta name="robots" content="noindex, nofollow">/);
  const guide = await readFile(new URL('../guide.html', import.meta.url), 'utf8');
  for (const id of ['markets', 'cli', 'faq']) assert.ok(guide.includes(`id="${id}"`), id);
  assert.ok(guide.includes('node cli/bin.mjs login --read-only'));
});

test('crawler assets ship with only the three public canonical pages', async () => {
  const dest = await mkdtemp(join(tmpdir(), 'moyu-crawlers-'));
  try {
    await buildStatic(dest);
    const sitemap = await readFile(join(dest, 'sitemap.xml'), 'utf8');
    assert.deepEqual([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]), [
      'https://advence-liz.github.io/cal/',
      'https://advence-liz.github.io/cal/guide.html',
      'https://advence-liz.github.io/cal/market.html',
    ]);
    assert.doesNotMatch(sitemap, /cli\.html|api\/|\/mcp|lastmod/);
    const robots = await readFile(join(dest, 'robots.txt'), 'utf8');
    assert.ok(robots.includes('Sitemap: https://advence-liz.github.io/cal/sitemap.xml'));
    assert.ok(robots.includes('Disallow: /api/'));
  } finally { await rm(dest, { recursive: true }); }
});

test('account responses never enter the offline service-worker cache', async () => {
  const handlers = new Map();
  let cached = 0;
  runInNewContext(await readFile(new URL('../service-worker.js', import.meta.url), 'utf8'), {
    URL,
    self: { location: { origin: 'https://calendar.example' }, addEventListener: (name, handler) => handlers.set(name, handler) },
    fetch: async () => ({ ok: true, headers: new Headers({ 'cache-control': 'private, no-store' }), clone: () => ({}) }),
    caches: { open: async () => ({ put: async () => { cached++; } }) },
  });
  for (const path of ['/api/account', '/api/watchlist', '/api/cli/account', '/api/cli/token', '/api/account/cli/credentials', '/api/auth/callback/github?code=private', '/account-config.json']) {
    let intercepted = false;
    handlers.get('fetch')({ request: { method: 'GET', url: `https://calendar.example${path}` }, respondWith: () => { intercepted = true; } });
    assert.equal(intercepted, false, path);
  }
  let pending;
  handlers.get('fetch')({ request: { method: 'GET', url: 'https://calendar.example/market.html' }, respondWith: promise => { pending = promise; } });
  await pending;
  await Promise.resolve();
  assert.equal(cached, 0);
});
