// CI test runner: loads tests.html in headless Chromium (via puppeteer) and
// fails the build if any suite has a non-green summary line.
// The site itself stays build-free; this script + package.json exist only
// for CI, not for running the app.
import puppeteer from 'puppeteer';
import { testMarket } from './test-market.mjs';
import { testClocks } from './test-clocks.mjs';
import { testDiscovery } from './test-discovery.mjs';
import { testFriendLinks } from './test-friend-links.mjs';
import { testCurrency } from './test-currency.mjs';

const PORT = process.env.TEST_PORT || 8080;
const url = new URL(`http://localhost:${PORT}/tests.html`);

const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();

page.on('console', (msg) => console.log('[page]', msg.text()));
page.on('pageerror', (err) => console.error('[pageerror]', err.message));

await page.goto(url.href, { waitUntil: 'domcontentloaded' });

// Poll until every suite summary leaves its "运行中…" placeholder — robust
// against long-lived connections that would starve a networkidle0 wait.
const deadline = Date.now() + 60000;
let summaries = [];
while (Date.now() < deadline) {
  summaries = await page.$$eval(
    'h2[id^="summary-"]',
    (els) => els.map((e) => ({ text: e.textContent, ok: e.className === 'ok' }))
  );
  if (summaries.length > 0 && summaries.every((s) => !s.text.includes('运行中'))) break;
  await new Promise((r) => setTimeout(r, 300));
}

if (summaries.length === 0) {
  console.error('No test summaries found — did tests.html load correctly?');
  process.exit(1);
}

let allOk = true;
for (const s of summaries) {
  console.log(s.ok ? '✓' : '✗', s.text);
  if (!s.ok) allOk = false;
}

try {
  await testFriendLinks(browser, url);
} catch (err) {
  console.error('✗ friend links browser flow', err);
  allOk = false;
}

try {
  await testClocks(browser, url);
} catch (err) {
  console.error('✗ clock browser flow', err);
  allOk = false;
}

try {
  await testDiscovery(browser, url);
} catch (err) {
  console.error('✗ discovery browser flow', err);
  allOk = false;
}

try {
  await testCurrency(browser, url);
} catch (err) {
  console.error('✗ currency browser flow', err);
  allOk = false;
}

try {
  await testMarket(browser, url);
} catch (err) {
  console.error('✗ market browser flow', err);
  allOk = false;
} finally {
  await browser.close();
}
process.exit(allOk ? 0 : 1);
