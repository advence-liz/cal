---
name: cal-release
description: 提交发布、部署 GitHub Pages 或 Render、验证线上版本、回滚时使用。
---

# 发布以线上版本和功能验证为完成标志

本流程需要本次用户的发布授权；没有授权时只做准备与只读检查。
本地测试走 [cal-development](../cal-development/SKILL.md)，数据语义走 [cal-maintenance](../cal-maintenance/SKILL.md)。

## 1. 先确认身份、目标和实际发布配置

准备 Git、GitHub CLI；涉及 Render 时另外安装 Render CLI 并用自己的账号交互登录。
CLI 的安装/登录随系统而异，先查看所装版本的 `--help`；不要复制作者的认证文件或私有 SSH 别名。
Git 提交身份、Git 推送凭据、`gh` API 账号是三件事，逐项核实，不为发布临时改全局 Git 身份。

```bash
git status --short
git remote -v
git config --show-origin user.email
gh auth status --hostname github.com
gh repo view advence-liz/cal --json viewerPermission,defaultBranchRef
gh api repos/advence-liz/cal/pages --jq '{url: .html_url, build_type: .build_type, source: .source}'
```

Pages 当前设置不完全由仓库工作流表达，以最后一条 API/仓库 Settings 为准；不要假设推任意分支就会发布。
GitHub CLI 返回无权限时，在新电脑使用有权限的账号登录后重查，不输出 token。

| 目标 | 源码中的构建入口 | 验收边界 |
| --- | --- | --- |
| GitHub Pages 网页 | 查询实际 Pages 设置；网页本身零打包 | 目标提交的 Pages 部署 + 公开网页 |
| Render 静态站 `moyu-calendar` | 静态构建脚本 → `dist/`；`/api/*` 同源 rewrite 到后端 | 静态服务的 live 提交 + 公开网页 + 同源账户代理 |
| Render API/MCP 后端 `moyu-calendar-mcp` | 根目录 `npm ci --omit=dev` → `npm start`，不构建静态包 | `/health` + `/mcp` 工具调用 + 安全旧网页跳转；启用账户时另验真实 OAuth |

公开站点和 MCP 地址以 [README](../../../README.md) 为索引。
上表是静态/API 分离的目标契约，`render.yaml`、服务实际配置与新实现待本地和线上验证，不能据此宣布已完成。网页（含 `market.html`、`cli.html`）只在两个静态入口托管，后端不 serve 静态文件。前端运行时代码只需核对两个静态目标；账户、MCP、代理契约或前后端共用假期快照变化时，另核对受影响后端版本，静态发布不代表后端已更新。`mcp/wrangler.jsonc` 是 Worker 兼容/benchmark 配置，不是当前生产 MCP 目标。

## 2. 核对基线、通过测试后再提交和建 PR

```bash
git fetch origin main
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
git diff
git diff --cached
```

若 main 已推进，整合基线后重新验证；不覆盖其他工作区或强推共享历史。
执行 development 的检查，确认不包含密钥、依赖目录、截图和 `dist/`；只暂存此次变更的明确文件。
按用户授权提交，随后推送当前任务分支：

```bash
git push -u origin HEAD
gh pr list --repo advence-liz/cal --head "$(git branch --show-current)" --state all --json number,state,mergedAt,url
```

若同分支 PR 已合并，后续推送不会加入已合并 PR；核对变更是否已在 main，未进入则创建新 PR，不能宣布已发布。
没有开放 PR 时使用 `gh pr create --repo advence-liz/cal --base main`，在正文写清范围、测试结果和未验项。
从返回值记录 PR 编号为 `PR`，不沿用旧任务的编号。

```bash
gh pr checks "$PR" --repo advence-liz/cal --watch --fail-fast
gh pr view "$PR" --repo advence-liz/cal --json headRefOid,state,mergeable,statusCheckRollup
```

只有检查通过且用户授权合并时，记录并核实待合并的完整 SHA 为 `HEAD_SHA`，再锁定该提交合并：

```bash
gh pr merge "$PR" --repo advence-liz/cal --squash --match-head-commit "$HEAD_SHA"
gh pr view "$PR" --repo advence-liz/cal --json state,mergedAt,mergeCommit
```

以 `mergeCommit.oid` 记录 `MERGED_SHA`；squash 后它通常不是原分支的 SHA。

## 3. 两个网页目标分别确认同一个提交

```bash
gh run list --repo advence-liz/cal --branch main --limit 20 --json databaseId,headSha,name,status,conclusion,url
```

选择 `headSha == MERGED_SHA` 的 Tests 和 Pages 部署；分别执行下式，不能拿旧绿灯当本次成功：

```bash
gh run watch "$RUN_ID" --repo advence-liz/cal --exit-status
```

Render 的声明配置与控制台实际 auto-deploy 设置可能不同；查询实际静态服务的部署，不把 YAML 或 GitHub 成功当 Render 已更新。
在已登录的 Render CLI 中核对服务名及 ID；以 `render --help` / `render services --help` 为准发现服务，记录静态站的 `SERVICE_ID`，不要误选 MCP。

```bash
render deploys list "$SERVICE_ID" --output json --confirm
```

若目标提交没有成为 live 部署，先用 `gh api repos/advence-liz/cal/commits/main --jq .sha` 重查最新 main，并查看正在进行/排队的 Render 部署。
若 main、live 或待发布目标已经推进到更新提交，当前发布已被后续版本取代：停止部署旧 SHA，改验最新版本；分支关系不清时先 fetch 并核对历史，不以“不相等”推断缺少部署。
同一目标提交已有排队或执行中的部署时，等待该部署结束并核验，不重复创建；失败则先查日志。
只有确认目标仍是当前 main、同一目标没有部署在途、没有更新的发布在途，并且本次已授权更新 Render，才显式发布同一个提交：

```bash
render deploys create "$SERVICE_ID" --commit "$MERGED_SHA" --wait --confirm --output text
render deploys list "$SERVICE_ID" --output json --confirm
```

确认目标部署 `status == live` 且 `commit.id == MERGED_SHA`；构建失败先查日志，不关闭检查绕过失败。
账户/API、MCP 代码或其假期快照确需上线时，单独核对并发布 API/MCP 后端；代理或 OAuth 分离变更还需同步核对静态站配置。数据在进程启动时加载，静态站更新不代表后端代码或数据更新。

## 4. 用公开页面与实际功能作最终验收

使用 development 中的浏览器方式，分别打开 README 的两个网页地址，不只查看 CI 或 HTTP 200。

- 页面与关键静态文件包含此次变更；涉及应用壳时核对线上 `CACHE_NAME` 与提交一致。
- 日历地区/语言、两个计算器、390/1280/1600 布局和深浅主题正常。
- 行情相关发布逐项验十二项真实价格/年化收益率、单位、来源时间及五项原生日线；国债验 BP/数据日，黄金验 CNH/克与依赖失败，自选验存储不可用；模拟接口测试不能替代这一步。
- 先联网加载行情，再断网，确认保留旧值并显示离线；全新离线访问不得凭空生成报价。
- MCP 发布检查 `/health`，再通过客户端调用一个实际工具核对返回；健康检查成功不等于工具语义正确。

报告 PR、完整合并 SHA、各目标部署结果、实际访问地址、已验/未验项；未验证成功的目标明确保留为未完成。

## 5. 静态站承载网页与同源账户，后端只提供 API 与 MCP，默认免费

**本节是静态/API 分离的发布契约；新实现、Blueprint 与控制台配置仍待本地及线上验证，不是已部署或已验收声明。** 网页壳与后端冷启动解耦，账户 API 可等待；不新增付费资源或第二个账户实例。`moyu-calendar-mcp` 保留原服务名与 MCP URL，账户和公开 MCP 仍共用一个 Node 进程。数据库使用专属 Neon 项目 `quiet-sea-31333872`（`moyu-calendar`），数据库 `calendar`、角色 `calendar_owner`，新加坡 PostgreSQL 16，不复用其他应用的账号表或密钥。

| 目标 | 路由与构建契约 |
| --- | --- |
| GitHub Pages | 托管网页；`account-config.json` 引导登录到 Render 静态站，不跨域读取云端列表 |
| Render Static Site `https://moyu-calendar.onrender.com` | 托管全部网页（含 `market.html`、`cli.html`）；构建 `node scripts/build-static.mjs`，发布 `dist/`；将 `/api/*` **rewrite** 到 `https://moyu-calendar-mcp.onrender.com/api/*`，不是浏览器 redirect |
| Node `https://moyu-calendar-mcp.onrender.com` | 只提供 `/api/*`、`/mcp`、`/health` 和安全旧网页跳转，不 serve 静态文件；构建仅 `npm ci --omit=dev`，不再运行 build-static；启动 `npm start` |

### OAuth 保留原注册回调，Cookie 落在静态站同源

```text
Render 静态站 /api/auth/* ──同源 rewrite──> Node 账户 API
  └─发起 GitHub 授权，状态 HttpOnly Cookie 属于静态站 origin
GitHub ──原注册回调──> Node /api/auth/callback/github?…
Node ──安全 302，保留 query──> 静态站 /api/auth/complete/github?…
静态站 ──同源 rewrite，携带状态 Cookie──> Node /api/auth/complete/github
Node ──调用标准 callback handler──> 校验状态、完成授权、设置会话
静态站代理响应 ──Set-Cookie──> 浏览器静态站同源 HttpOnly 会话
```

原后端 callback 只安全转发 query 到固定配置的静态 origin；不在原后端域名消费状态或设置新的登录会话。`complete` 路由经静态代理到达后端后调用标准 callback handler，不绕过 state 校验。代理需保留 query、Cookie、Set-Cookie 和响应状态；不得把 Cookie 的 Domain 或最终页面 Location 指回后端，也不能允许 query 控制任意跳转目的地。前端只从静态站同源调用账户 API，不依赖跨站 Cookie。

1. 按应用分配 Render workspace，日历静态站与 API/MCP 后端归在一起，其他应用归另一个 workspace。部署前核对实际 Hobby/Free 套餐及免费时数；同工作区免费 Web 实例共享额度，静态站不消耗该实例时数。CLI 不支持创建工作区时由用户在控制台创建，再用 CLI 配置服务。跨工作区不能直接转移服务，需要重建并处理地址、回调、前端代理和环境变量，先验新服务再切换、停用旧服务。
2. 对照上表更新并核对 Blueprint 与实际服务：后端 `NODE_ENV=production`，Node 版本以 Blueprint 为准，安装使用根锁文件与 MCP workspace，不额外安装或启动第二个进程。静态 `/api/*` rewrite 应优先于页面兜底规则；核实 Render 实际代理行为，不把声明配置当成功证据。
3. 未配置账户参数时，后端目标是公开 API/MCP 与健康检查，不托管游客网页；静态 `account-config.json` 可设 `origin: null` 禁用云同步。部分账户配置应使启动失败。启用账户使用日历专属 GitHub OAuth App，只申请 `read:user`、`user:email`，不申请仓库权限；注册回调仍为 `https://moyu-calendar-mcp.onrender.com/api/auth/callback/github`，不改到静态站。
4. 保留 `CAL_ACCOUNT_ORIGIN=https://moyu-calendar-mcp.onrender.com`，新增 `CAL_WEB_ORIGIN=https://moyu-calendar.onrender.com`；一次配齐 `CAL_DATABASE_URL`、`CAL_AUTH_SECRET`、`CAL_GITHUB_CLIENT_ID`、`CAL_GITHUB_CLIENT_SECRET`，通过平台凭据管理保存，不写 dotenv、密钥命令参数、仓库或日志。Neon 使用非 pooled 连接以满足启动迁移的会话级锁；生产强制 TLS 证书校验。不轮换既有 CLI token 所依赖的密钥或数据库，以保留既有授权。
5. 两个静态入口的 `account-config.json` 目标为 `{"origin":"https://moyu-calendar.onrender.com"}`，所以 GitHub Pages 登录也进入 Render 静态站；CLI device `verification_uri` 目标为 `https://moyu-calendar.onrender.com/cli.html`。先通过本地测试，再按授权部署静态站与受影响后端，确认目标 live 后执行下面的真实验收，失败或未验不能宣布迁移完成。

### HTTP 探针与浏览器验收都通过后，才算发布完成

以下命令仅为待执行的线上探针；超时覆盖免费后端冷启动，不跟随回调跳转，也不使用真实授权 code：

```bash
curl -i --max-time 120 https://moyu-calendar-mcp.onrender.com/health
curl -I --max-time 30 https://moyu-calendar.onrender.com/market.html
curl -I --max-time 30 https://moyu-calendar.onrender.com/cli.html
curl -i --max-time 30 https://moyu-calendar.onrender.com/account-config.json
curl -i --max-time 30 https://advence-liz.github.io/cal/account-config.json
curl -I --max-time 120 https://moyu-calendar-mcp.onrender.com/market.html
curl -I --max-time 120 https://moyu-calendar-mcp.onrender.com/cli.html
curl -I --max-time 120 https://moyu-calendar-mcp.onrender.com/styles.css
curl -i --max-time 120 'https://moyu-calendar-mcp.onrender.com/api/auth/callback/github?code=probe&state=probe'
curl -i --max-time 120 'https://moyu-calendar.onrender.com/api/auth/complete/github?code=probe&state=probe'
```

| 待验项 | 通过判据 |
| --- | --- |
| 静态与后端边界 | 两个静态入口的网页/关键文件来自目标提交；后端旧网页只安全跳到静态站，资源请求不返回文件；未知路径、路径穿越及外部跳转输入不泄漏文件或形成开放重定向 |
| 同源代理与回调 | 后端 callback 返回 302 到固定静态 `/api/auth/complete/github` 且保留 query；静态 complete 到达标准 handler，无效 state 被拒绝，不被静态 fallback 返回 HTML；探针不等于真实 OAuth 通过 |
| 真实 OAuth 与账户 | 从两个入口登录并回到静态页面，检查状态/会话 HttpOnly Cookie 及账户请求均为静态同源；两台浏览器增删、刷新同步、显式导入、会话过期和退出通过 |
| 冷启动隔离 | 后端闲置冷启动或本地故障模拟时网页壳不等待 Node；账户调用可等待并有失败反馈，不把后端健康检查当网页加载前置 |
| 兼容性与 CLI/MCP | 旧后端浏览器 Cookie 不迁移，明确提示需重登；既有 CLI token 仍能调用，新 device 授权链接进入静态 `/cli.html`；原 MCP URL 通过原生客户端实际工具调用 |

公开 MCP 保持无账户访问权限，拒绝浏览器 Origin；账户 API 单独验证同源请求与 HttpOnly 会话。游客自选存 localStorage，云端自选不落入游客缓存；`/api/`、账户配置及 private/no-store 响应不进入 Service Worker 缓存。两个静态日历入口仍可独立离线使用；账户与 MCP 共用重启、内存和启动故障边界，但不再阻塞静态网页壳。

## 6. 回滚通过新的提交恢复行为，保持缓存版本前进

先确认受影响目标和最近一个已验证提交；紧急回滚与数据回滚也需要明确授权。

1. 从当前 main 创建隔离修复分支，检查坏提交是否为普通/squash 提交；真正的 merge commit 需先确认 mainline，不能猜 `-m`。
2. 用 `git revert --no-commit <坏提交>` 撤销目标内容，不 reset/force-push 共享 main。
3. 若撤销应用壳，将 `CACHE_NAME` 改为比当前线上更新的新标识，而不是恢复旧缓存名。
4. 重跑受影响测试，授权后提交新 PR，按本流程重新发布两个目标并回归。
5. Render 控制台临时回滚只影响所选服务；随后用 Git 修复并重新对齐两站及必要的 MCP，避免下一次自动部署把故障带回。
