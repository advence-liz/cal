---
name: cal-setup
description: 换电脑、首次克隆、安装依赖、启动日历或排查开发环境时使用。
---

# 新电脑只需仓库和公开开发工具

本地网页、测试和 MCP 开发不需要生产凭据，也不需要作者电脑的全局配置；发布权限另见 [cal-release](../cal-release/SKILL.md)。

## 1. 先准备 Node 24、Python 3 和 Git

支持按以下 POSIX 命令在 macOS、Linux 或 Windows 的 WSL 中操作；原生 Windows 的 shell 与软链接行为未在此流程验收。
安装 Node.js 24.x（自带 npm）、Python 3、Git；浏览器由项目的 Puppeteer 下载。
在新电脑上检查实际版本，不沿用旧电脑的 SSH 主机别名或路径。

```bash
git --version
node --version
npm --version
python3 --version
```

Node 版本要求以 `mcp/package.json` 的 `engines` 和 `.github/workflows/test.yml` 为准；Python 脚本使用标准库。
网络需要能访问 npm 包源与 Puppeteer 的浏览器下载源；遇到下载失败先检查网络/代理，不跳过浏览器测试。
Linux 缺少 Chrome 系统库时，按 Puppeteer 启动错误补齐对应发行版依赖；不要默认以 root 运行或关闭浏览器沙箱。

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

网页是原生 ES modules 的静态 PWA，预览不需要打包；根目录依赖用于浏览器测试，`mcp/` 有独立的锁文件。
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

## 完成时给出可核验结果

报告系统/Node/Python 版本、所在 checkout、预览 URL、执行过的检查及失败项。
如果没有另一种操作系统或真实全新电脑的验证，只报告实际演练环境，不声称所有平台都已通过。
