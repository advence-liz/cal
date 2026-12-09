---
name: cal-setup
description: 换电脑、首次克隆、安装依赖、启动失败、自维护审计或检查项目可迁移性时使用。
---

# 新电脑只需仓库和公开开发工具

本地网页、测试和 MCP 开发不需要生产凭据，也不需要作者电脑的全局配置；发布权限另见 [cal-release](../cal-release/SKILL.md)。

## 1. 先准备 Node 24、Python 3 和 Git

支持按以下 POSIX 命令在 macOS、Linux 或 Windows 的 WSL 中操作；原生 Windows 的 shell 与软链接行为未在此流程验收。
安装 Node.js 24.x（自带 npm）、Python 3、Git；浏览器由项目的 Puppeteer 下载。
完整 `npm test` 还需可用的 Docker Engine/Desktop：账户回归自动创建仅绑定 loopback 的临时 PostgreSQL 16 容器，不挂数据卷，结束后删除；无需生产数据库或 GitHub 密钥。
在新电脑上检查实际版本，不沿用旧电脑的 SSH 主机别名或路径。

```bash
git --version
node --version
npm --version
python3 --version
```

Node 版本要求以 `mcp/package.json` 的 `engines` 和 `.github/workflows/test.yml` 为准；Python 脚本使用标准库。
网络需要能访问 npm 包源与 Puppeteer 的浏览器下载源；遇到下载失败先检查网络/代理，不跳过浏览器测试。
Linux 还需 ZIP 解压器；Debian/Ubuntu 可先安装 `unzip`，Chrome 系统库按 Puppeteer 启动错误补齐，不靠 root 运行浏览器解决。
`npm ci` 成功不代表浏览器安装成功：当前锁定的 Puppeteer 会将下载失败打印为警告；下面的显式 Chrome 安装会检查可执行文件并以失败退出码暴露安装错误，能否启动仍由浏览器测试验证。
若安装报目录存在但 executable 缺失，先查首次下载/解压错误；修好前置条件后，只清理本轮确认失败的缓存，不删共享缓存或跳过浏览器测试。
当前自动浏览器 runner 固定传入 `--no-sandbox`，只用于可信源码和受控测试环境；它不提供 Chrome 沙箱隔离，手动浏览器验证不要照搬此开关。

## 2. 克隆后在仓库根安装锁定依赖

首次获取公共仓库不需要个人 SSH 配置；已有 checkout 则先确认目录与分支，不覆盖本地工作。

```bash
git clone https://github.com/advence-liz/cal.git
cd cal
npm ci
npm exec -- puppeteer browsers install chrome
npm ci --prefix mcp
npm run check:context
```

网页是原生 ES modules 的静态 PWA，预览不需要打包；根目录 `npm ci` 通过 workspace 安装账户与 MCP 的统一后端依赖。`mcp/` 仍保留独立锁文件，供单独测试工具和 Worker 兼容链路；生产只启动根目录的一个 Node 服务。
需要改代码时，先按 [cal-development](../cal-development/SKILL.md) 创建隔离 worktree，并在新 worktree 内安装依赖；依赖不会随 worktree 自动复制。

## 3. 通过 HTTP 打开页面，不双击 HTML

终端一，在仓库根运行并保持进程；端口占用时选择其他空闲端口，不终止陌生进程。

```bash
python3 -m http.server 8127 --bind 127.0.0.1
```

打开 `http://localhost:8127/`、`http://localhost:8127/market.html`、`http://localhost:8127/tests.html`。
结束预览时在终端一按 Ctrl-C；不要把源码目录的预览服务公开到外网。

终端二，在同一个 checkout 中验证；若更换端口，同步修改 `TEST_PORT`。

```bash
TEST_PORT=8127 npm test
```

首次运行后的完整检查、MCP 启动和功能验收见 [cal-development](../cal-development/SKILL.md)，不要仅凭首页能打开判断安装完成。

## 4. 将本地开发与生产账号分开

| 操作 | 需要什么 |
| --- | --- |
| 启动网页、运行自动测试、构建静态包 | 上面的开发工具；无需 API Key |
| 查看真实行情 | 能访问供应商公开接口的网络；断网并不妨碍日历核心功能 |
| 本地 MCP | `mcp/` 依赖；无需接入任何模型供应商 |
| 推送、PR、查看私有发布设置 | 自己的 GitHub 写权限、Git 认证与 `gh` 登录 |
| 发布/回滚 Render | 自己的 Render 服务权限和 CLI 登录 |

不要复制旧电脑的凭据文件或将它们提交进仓库；在新电脑交互登录相应平台。
`.agents/skills/` 是正文，`.claude/skills/` 是相对软链接；缺少自动发现能力的工具直接读取正文即可。
`skill-creator`、`skill-surgeon`、`agent-browser` 和公司内部 MCP 均不是安装、开发或运行本项目的必需条件。

## 5. 自维护先审计证据，再决定是否改造

以源码、锁文件和 CI 为准，在对话内列「能力、现有入口、证据、缺口」短表，不另建审计报告或复制四类操作手册。
默认只读；普通业务 bug 仍走 development，不借机重构上下文、升级依赖或更新业务数据。

| 能力 | 验收方式 | 不能据此声称 |
| --- | --- | --- |
| 结构契约 | `npm run check:context` 检查入口、链接、软链接及验收脚本的失败/清理行为 | Agent 已实际加载 |
| 干净环境 | 下方可重复演练；记录系统和工具版本 | 真实新电脑、其他系统或真实行情源通过 |
| 实际加载 | 记录真实客户端版本；隔离 HOME/配置，在新会话检查项目指令和技能列表，并比较禁用技能的负例 | 模型会选对 skill；自行模拟加载器不算证据 |
| 模型行为 | 另获模型调用授权后，以自然语言任务测试选流程、只读权限及完成质量，保留正反例 | 一次成功即证明效果提升 |
| 合并门禁 | 只读查询实际分支保护、effective rules、required checks 及 bypass 范围 | CI 绿等于强制门禁生效 |

实际加载没有可靠诊断就标「未验」；不要为补证据默认启动付费模型、读取凭据或修改权限。
协议桩即使驱动了真实 CLI，也只能证明加载/工具边界，不算模型自然选择技能的证据。
结构、加载、模型行为分别记录结果；未运行的项保留未验，不重试挑选成功样本。

### 干净环境演练不复用个人依赖和缓存

需先确认允许联网下载公开 npm 依赖和 Chrome，再在仓库根执行：

```bash
npm run check:portable
```

命令不需要先安装根依赖。它按 Git 跟踪清单复制当前工作区文件（另含验收脚本自身），不复制任意未跟踪文件；新增源文件应先检查并加入 Git 清单再演练。
不复制 Git 元数据、dotenv、个人 npm/Agent 配置或仓库外软链接；验收子进程不继承父进程凭据与 Node 注入配置。
账户测试只透传当前 Docker context 的本机 Unix socket 地址，不复制 Docker 配置或连接远程 daemon；需先启动本机 Docker。
启动命令的 npm/Node 驱动仍使用调用方环境；若它受个人 `NODE_OPTIONS` 或 npm 设置影响，先在干净终端启动，不能把子进程隔离当作入口驱动已隔离。
在临时 HOME、npm/浏览器缓存中执行锁定安装、结构检查、Node/Python 测试、MCP 客户端测试、静态构建和浏览器交互。
HTTP 仅监听 loopback 并由系统分配端口；各步骤串行、有超时，整轮工作预算 15 分钟，复制在文件边界检查取消；结束或 Ctrl-C 时终止本轮拥有的进程组并删除临时目录。
清理阶段等待目录删除完成，不计入工作预算，期间保留信号处理器以免再次 Ctrl-C 打断删除。
取消最多再等 2 秒便强制收束，不因被后代占用的管道无限等待；主动脱离进程组的守护进程不在清理保证内。
这不是容器/操作系统安全沙箱；仍复用本机 PATH 中的工具和系统库，不应在不可信源码上运行。
完整安装成本高，不默认每次提交都跑；脚本的隔离、失败、取消、端口占用和清理回归已挂在现有 context 检查里。

### 依赖审计区分生产安装与开发工具

在仓库根分别检查两个锁文件；`npm audit` 的退出码受 `audit-level` 阈值影响，读取告警详情，不只看退出码，也不用强制修复掩盖风险：

```bash
npm audit
npm audit --omit=dev
npm audit --prefix mcp
npm audit --omit=dev --prefix mcp
```

用 `npm ls <包名> --all`（MCP 加 `--prefix mcp`）核对引入链；优先按 GHSA、缺失时按 registry 公告 ID 去重，上层依赖的连带告警不算新增漏洞。
对照 `render.yaml`、实际部署安装命令和锁文件判断暴露范围；开发依赖告警不等于生产漏洞，`--omit=dev` 为 0 也不覆盖浏览器二进制、系统库或未收录漏洞。
升级需另获授权，先查上游兼容版本及 Node 要求，再跑受影响测试；不默认执行 `npm audit fix --force` 或强行覆盖传递依赖主版本。

### 门禁配置只能查，不能借审计改权限

仓库身份先核对 `git remote -v`；以下只读查询使用自己的 `gh` 登录，不复制旧电脑凭据：

```bash
gh api repos/advence-liz/cal/branches/main/protection
gh api repos/advence-liz/cal/rulesets --paginate
gh api repos/advence-liz/cal/rules/branches/main --paginate
```

若返回 ruleset ID，再读取相应详情核对 enforcement、required checks、bypass actors 和 merge queue；工作流名称以实际 CI 为准。
`Branch not protected` 仅描述传统分支保护，仍需结合 rulesets；403/泛化的 404 表示证据不足，不能直接当作没有保护。
修改 required checks、bypass、权限或发布仍需本次单独授权，审计不自动开 PR、推送或部署。

## 完成时给出可核验结果

报告系统/Node/Python 版本、所在 checkout、预览 URL、执行过的检查及失败项。
如果没有另一种操作系统或真实全新电脑的验证，只报告实际演练环境，不声称所有平台都已通过。
