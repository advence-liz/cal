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
| Render 静态备用站 `moyu-calendar` | `render.yaml`：静态构建脚本 → `dist/` | 静态服务的 live 提交 + 公开网页 |
| Render 只读 MCP `moyu-calendar-mcp` | `render.yaml`：独立安装/启动 `mcp/` | `/health` + `/mcp` 工具调用 |

公开站点和 MCP 地址以 [README](../../../README.md) 为索引。
网页不依赖 MCP；只改前端不要顺带重部署 MCP。`mcp/wrangler.jsonc` 是 Worker 兼容/benchmark 配置，不是当前生产 MCP 目标。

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
MCP 代码或其假期快照确需上线时，单独核对并发布 MCP 服务；数据在进程启动时加载，静态站更新不代表 MCP 数据更新。

## 4. 用公开页面与实际功能作最终验收

使用 development 中的浏览器方式，分别打开 README 的两个网页地址，不只查看 CI 或 HTTP 200。

- 页面与关键静态文件包含此次变更；涉及应用壳时核对线上 `CACHE_NAME` 与提交一致。
- 日历地区/语言、两个计算器、390/1280/1600 布局和深浅主题正常。
- 行情相关发布逐项验十二项真实价格/年化收益率、单位、来源时间及五项原生日线；国债验 BP/数据日，黄金验 CNH/克与依赖失败，自选验存储不可用；模拟接口测试不能替代这一步。
- 先联网加载行情，再断网，确认保留旧值并显示离线；全新离线访问不得凭空生成报价。
- MCP 发布检查 `/health`，再通过客户端调用一个实际工具核对返回；健康检查成功不等于工具语义正确。

报告 PR、完整合并 SHA、各目标部署结果、实际访问地址、已验/未验项；未验证成功的目标明确保留为未完成。

## 5. 账户云同步独立部署，不改变两个静态站或 MCP 的职责

`account/render.yaml` 是需单独选择的免费 Node 服务配置，不属于根 Blueprint 的自动发布；数据库使用独立 Neon 项目，不复用其他应用的账号表或密钥。当前已创建的日历项目为 `quiet-sea-31333872`（`moyu-calendar`），数据库 `calendar`、角色 `calendar_owner`，新加坡 PostgreSQL 16；部署前仍需核对项目与组织的实际 Free 套餐。

1. 获得本次上线授权后，在 Render 创建该独立服务并记录平台返回的实际 HTTPS origin；先检查 workspace 免费时数，免费 web 实例共享额度，不能默认新增实例没有影响。
2. 注册日历专属 GitHub OAuth App，回调填写实际 origin 加 `/api/auth/callback/github`，只使用登录所需的 `read:user`、`user:email`，不申请仓库权限。
3. 通过平台凭据管理配置 `CAL_ACCOUNT_ORIGIN`、`CAL_DATABASE_URL`、`CAL_AUTH_SECRET`、`CAL_GITHUB_CLIENT_ID`、`CAL_GITHUB_CLIENT_SECRET`；连接串和密钥不写 dotenv、命令参数、仓库或日志。Neon 使用非 pooled 连接以满足迁移的会话级锁；生产强制 TLS 证书校验。`NODE_ENV=production`，Node 版本以 Blueprint 为准。
4. 服务构建锁定生产依赖与静态包，启动时持锁迁移账户表。确认登录服务和静态页同源；不依赖 GitHub Pages 或备用站跨域携带第三方 Cookie。
5. 在真实服务验证 GitHub 授权、返回页面、两台浏览器增删与刷新同步、显式导入、会话过期和退出。通过后把 `account-config.json` 的 `origin` 设为平台返回的实际 origin，再按本文发布两个静态入口；不得把测试会话当作真实 OAuth 已验。

默认配置 `origin: null` 表示只启用本机自选，不渲染可用的登录按钮。静态站配置后仅引导用户进入同源云同步站，可带上品种 ID 供登录后明确确认导入；不会后台跨域读取云端列表。游客自选只存 localStorage，云端自选不落入游客缓存；`/api/`、账户配置及 private/no-store 响应不进入 Service Worker 缓存。数据库或登录故障不影响离线日历和游客模式。

## 6. 回滚通过新的提交恢复行为，保持缓存版本前进

先确认受影响目标和最近一个已验证提交；紧急回滚与数据回滚也需要明确授权。

1. 从当前 main 创建隔离修复分支，检查坏提交是否为普通/squash 提交；真正的 merge commit 需先确认 mainline，不能猜 `-m`。
2. 用 `git revert --no-commit <坏提交>` 撤销目标内容，不 reset/force-push 共享 main。
3. 若撤销应用壳，将 `CACHE_NAME` 改为比当前线上更新的新标识，而不是恢复旧缓存名。
4. 重跑受影响测试，授权后提交新 PR，按本流程重新发布两个目标并回归。
5. Render 控制台临时回滚只影响所选服务；随后用 Git 修复并重新对齐两站及必要的 MCP，避免下一次自动部署把故障带回。
