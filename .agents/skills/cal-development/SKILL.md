---
name: cal-development
description: 开发日历功能、修复问题、运行测试、验证页面或本地 MCP 时使用。
---

# 先复现和测试，再修改最小范围

环境未就绪先走 [cal-setup](../cal-setup/SKILL.md)；假日、宜忌和行情语义另读 [cal-maintenance](../cal-maintenance/SKILL.md)。

## 1. 在隔离 checkout 里工作

检查仓库、当前分支和未提交内容；不把其他任务的改动混进来。
从实际目标分支创建独立 worktree；下例分支名/目录仅为示例，已在隔离 worktree 内则无需嵌套创建。

```bash
git status --short
git remote -v
git fetch origin main
git worktree add -b feat/my-change ../cal-my-change origin/main
```

进入新目录后执行 setup 中的依赖安装；后续命令均在该 worktree 根目录运行。
根因不明先复现；bug 或业务逻辑修改先写能失败的测试，再修实现，保留失败输出和通过输出。
遇到第三方兼容性第一次修复失败，先读源码/权威说明再继续，不连续猜修复。

## 2. 按边界定位，不给静态网页添加隐式后端依赖

| 边界 | 从哪里开始看 | 变更时关注 |
| --- | --- | --- |
| 网页交互与双语 | `index.html`、`app.js`、`i18n.js`、`styles.css` | 三档布局、语言切换、两个工作日计算器 |
| 日期与假期计算 | `workday.js`、`holidays.js`、`calendar.js`、地区配置与 `data/` | 地区周末、补班、年份覆盖、来源口径 |
| 农历与宜忌 | `lunar-adapter.js`、`vendor/lunar.js`、覆盖层 | 使用 maintenance 的对源验收，不手改生成数据 |
| 行情 | `market-data.js`、`market.js`、`market.css`、`market.html` | 单位/品种、真实源可用性、缺失值和失效状态 |
| GitHub 登录与自选同步 | `account/`、`watchlist.js`、`account-config.json` | 独立 Neon、同源 HttpOnly 会话、用户隔离、显式导入与退出恢复本机自选 |
| 只读 MCP | `mcp/` | 网页独立运行；工具边界与输入验证 |
| 发布产物与离线 | `scripts/build-static.mjs`、`service-worker.js` | 静态文件白名单与缓存版本 |

新增浏览器功能需同步检查静态发布白名单和 Service Worker shell；修改应用壳或运行时 JS/HTML/CSS 时递增 `CACHE_NAME`，让旧 PWA 客户端更新。
纯开发说明、skills 和测试改动不需要为此递增缓存版本。
`.main` 使用三档 grid-template-areas：≥1360 三栏、821–1359 两栏、≤820 单列；调整布局位置在 `styles.css` 的 areas 中完成。

## 3. 用 CI 同源命令验收，而不保存易过时的测试数量

保持 setup 的本地 HTTP 服务运行；浏览器测试的端口默认是 8080，下面显式使用 8127。

```bash
npm run check:context
TEST_PORT=8127 npm test
node --test scripts/build-static.test.mjs scripts/market-data.test.mjs
npm test --prefix mcp
python3 -B -m unittest discover -s scripts -p 'test_vendor_holidays_intl.py'
node scripts/build-static.mjs
git diff --check
```

`.github/workflows/test.yml` 是发布检查命令的权威；该文件变化时同步本节。
`npm test` 含真实临时 PostgreSQL 的账户 API/浏览器回归、日历套件与行情交互回归；需先启动 Docker。`npm run test:account` 可单跑账户与自选模型，测试签名会话不是已完成真实 GitHub OAuth 的证据。行情请求在专项测试里被拦截为确定性数据，不能据此声称供应商线上可用。
浏览器 runner 按摘要轮询完成，不改回 `networkidle0` 等待；新增异步套件用 test-harness 的 `checkAsync`，并在 `tests.html` 中 await 对应入口。
`node scripts/build-static.mjs` 生成可丢弃的 `dist/`；不要提交生成产物。

改到未列入默认 CI 的维护脚本时，另跑相应专项测试：

```bash
python3 -B -m unittest discover -s scripts -p 'test_check_holiday_sources.py'
```

新增测试应接入实际 runner/CI，而不是只创建无人执行的测试文件。

## 4. UI 必须真的打开检查，Puppeteer 不依赖个人浏览器工具

至少检查 1600、1280、390 宽度及深浅主题；保留日历首屏布局、计算器和键盘操作。
可在本地服务运行时执行下面的截图命令；图片保存在系统临时目录，不进仓库。

```bash
node --input-type=module <<'JS'
import puppeteer from 'puppeteer';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = await mkdtemp(join(tmpdir(), 'cal-ui-'));
const base = `http://localhost:${process.env.TEST_PORT || 8127}/`;
const browser = await puppeteer.launch();
try {
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error));
  for (const [name, path] of [['home', ''], ['market', 'market.html#nasdaq']]) {
    await page.goto(new URL(path, base).href, { waitUntil: 'networkidle2' });
    for (const width of [1600, 1280, 390]) {
      await page.setViewport({ width, height: 1000 });
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error(`Overflow: ${name}/${width}`);
      await page.screenshot({ path: join(out, `${name}-${width}.png`), fullPage: true });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.screenshot({ path: join(out, `${name}-dark.png`), fullPage: true });
  }
  console.log(out);
} finally { await browser.close(); }
JS
```

截图只是证据采集：仍需打开图片看布局，并实际操作语言切换、两个计算器与此次修改的功能。
行情改动要在真实网络逐个切换十二项，检查价格/年化收益率、单位、源时间及五项原生日线；国债核对独立数据日与 BP，黄金核对 CNH 口径和双源失败暂停换算，再验自选持久化、断网与恢复刷新。
不要把截图成功、模拟数据通过或静态类型检查当作功能已经验收。

## 5. 统一后端同时提供网页、账户与 MCP

在仓库根安装依赖后，另开终端启动同一个后端：

```bash
node scripts/build-static.mjs
npm start
```

默认端口为 8130，可用 `PORT` 改端口；开发绑定 loopback，生产绑定 `0.0.0.0`。未配置任何 `CAL_*` 账户参数时只提供游客网页与公开只读 MCP；仅配置一部分参数会拒绝启动，不静默禁用认证。

用实际端口访问 `/health`、`/market.html` 和 `/mcp`；MCP 只接受无浏览器 Origin 的原生客户端请求，GET 返回 405 不等于故障。账户 API 的会话与 Origin 规则独立，公开 MCP 不获得账户数据访问权限。

`npm start --prefix mcp` 仍可单独调试工具，默认端口 10000；它不是额外的生产部署目标。测试默认命令以根目录与 `mcp/package.json` 为准；Cloudflare Worker 兼容文件不表示本次需要发布 Worker。

## 小红书小工具独立打包，不混入网站产物

```bash
npm run test:minitool
npm run build:minitool
```

- 构建依赖锁定的 esbuild 与系统 `zip`，ZIP 完整性测试还需 `unzip`；缺失时先补齐环境，不绕过归档测试。源码在 `minitool/`，复用原有月历、农历、工作日与拼假模块；构建将 `data/holidays-YYYY.json` 的非空中国大陆快照编入包，不改生成数据。输出的临时目录和 ZIP 绝对路径由命令打印，产物不提交。
- 仅离线中国大陆日历，不含行情、账户、云同步或站外跳转；未收录年份的计算必须提示仅按周末估算，拼假不跨越未收录年份。更新假期快照后需重新打包、预览与提交审核，不能依赖页面自动联网更新。
- 按官方小工具当前规范检查：Chrome 61 / ES2017、iOS 18.4；脚本外置，农历 UMD 保持独立 classic script，禁止联网、外链、iframe、动态执行及下载。`license.json` 保留农历库许可；原生安全区按 `getWindowInfo` 的实际矩形避让。
- 默认 `npm test` 已接入打包与受限浏览器用例。移除新 API、禁网络/存储和模拟原生桥只是本地构造验收，不等于旧客户端或小红书真机通过；仍须通过官方上传校验、App 内预览和实际挂载入口验证。
- 官方入口从创作服务平台「Builder Hub → 小工具」进入；实名、扫码及新权限授权由本人完成。平台拦截时保留本地成果，不绕过，不把成功生成 ZIP 报成审核通过或已上线。

## 完成时区分本地通过与已发布

报告改动范围、真实命令结果、UI/外部源验证情况及未验项。
发布另走 [cal-release](../cal-release/SKILL.md)；没有发布授权时保留本地结果，不自动推送或合并。
