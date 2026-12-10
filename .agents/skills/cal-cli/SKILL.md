---
name: cal-cli
description: 安装或使用摸鱼日历 moyu CLI、登录授权、搜索行情、读写云端自选或让 AI 调用个人账户能力时使用。
---

# CLI 使用独立授权操作云端自选，不经过大模型

**`moyu` 提供行情搜索与个人云端自选操作；公开日历查询仍走 MCP。** 本文是用户与有本地命令执行能力的 AI 助手共用的指南，不需要 LangChain、模型 API Key 或生产数据库权限。

| 目标 | 入口与边界 |
| --- | --- |
| 搜索股票、ETF 等品种 | CLI 公开搜索，不需要登录；新增前核对真实行情验证结果 |
| 读取、添加或移除个人自选 | CLI 独立凭据，浏览器明确授权；不会读写游客本机自选 |
| 查假期、算工作日或比较时区 | [公开只读 MCP](../../../README.md#用-mcp-查假期和算工作日)，没有账户数据权限 |

## 1. 安装源码后直接运行，不依赖全局命令

使用 Node.js 24.x、Git，以及能访问账户服务和行情供应商的网络。直接运行 CLI 只用 Node 内置和仓库本地模块，不必安装 npm 依赖、Python、Docker 或本地数据库；完整开发环境另见 [cal-setup](../cal-setup/SKILL.md)。

首次获取仓库：

```bash
git clone https://github.com/advence-liz/cal.git
cd cal
node cli/bin.mjs --help
```

已有 checkout 时先确认当前目录和分支，不重复克隆、不覆盖本地修改。下文命令均在仓库根执行；从其他目录调用时，将 `cli/bin.mjs` 换成当前 checkout 中该文件的绝对路径。

可读输出也可用 `npm run cli -- <命令>`；程序解析 JSON 时优先直接运行 `node cli/bin.mjs`，避免 npm 自身日志混入输出。包内声明的可执行名是 `moyu`，但尚未发布 npm 包，源码安装不会自动提供全局 `moyu` 命令；不要运行来源不明的 `npx moyu`。

凭据存储前置条件：

- macOS：系统钥匙串，使用系统自带 `security`。
- Linux：安装发行版提供的 `secret-tool`（Debian/Ubuntu 包名 `libsecret-tools`），并有可访问、已解锁的 Secret Service 与 D-Bus 用户会话；仅安装命令行工具还不够。
- 无桌面环境、容器或 WSL 不保证存在密钥环会话；原生 Windows 凭据存储暂不支持。不能保存时会报错，不降级成明文文件。

## 2. 人工核对账户与验证码后才批准登录

```text
CLI 发起请求 → 浏览器登录 GitHub → 核对账户、验证码及权限 → 明确批准
                                                              ↓
                                    CLI 获取独立凭据 → 系统凭据管理器
```

```bash
node cli/bin.mjs login --read-only
node cli/bin.mjs whoami --json
node cli/bin.mjs watchlist list --json
```

只读模式授予 `watchlist:read`。需要增删自选时使用 `login`，授予 `watchlist:read` 与 `watchlist:write`；已有登录不能静默替换或升级，确认需要更换后先 `logout` 再登录。

默认尝试打开浏览器；不能自动打开时运行 `login --no-open`，由本人打开终端给出的授权页。浏览器与 CLI 使用同一账户，核对两个界面的验证码，仅批准自己刚发起的请求。登录请求有效期 10 分钟，终端应保持运行；拒绝或过期后需重新发起。

授权凭据有效期 30 天。网站登录态与 CLI 凭据独立：网站退出不会撤销 CLI，CLI 退出也不会退出网站。查看 `whoami` 返回的账户和 scopes，不以浏览器头像推断 CLI 正在使用哪个账户。

## 3. 先确认指标身份，再按单项增删并回读

| 命令（前缀均为 `node cli/bin.mjs`） | 作用 |
| --- | --- |
| `--help` | 显示命令、选项与环境变量 |
| `login [--read-only] [--no-open]` | 发起浏览器设备授权 |
| `whoami` | 返回当前账户和实际权限 |
| `market search <name-or-code>` | 搜索名称或代码，并获取行情验证结果 |
| `watchlist list` | 返回当前账户的云端自选 ID |
| `watchlist add <id-or-code>` | 添加一个品种，要求写权限 |
| `watchlist remove <id-or-code>` | 移除一个品种，要求写权限 |
| `logout` | 撤销当前 CLI 服务端凭据，再清理本机存储 |

例如，用户已明确要求添加苹果股票时：

```bash
node cli/bin.mjs whoami --json
node cli/bin.mjs market search AAPL --json
node cli/bin.mjs watchlist list --json
node cli/bin.mjs watchlist add usAAPL --json
node cli/bin.mjs watchlist list --json
```

先检查候选 `id`、`name`、`type`、`currency`、`verified` 与 `asOf`，选定正确市场和品种。`verified: true` 表示本次拿到可解析行情，不保证交易所实时；以 `asOf` 判断数据时间。移除使用 `watchlist remove usAAPL --json`，不要靠名称猜出另一个市场的 ID。

自选上限 40 项；重复添加或移除同一 ID 是幂等操作。请求中断或结果不确定时先回读列表再决定是否重试，不整表覆盖，也不顺手清理其他自选。CLI 与网站共享云端数据，网页可能需要刷新才能显示另一端的修改。

## 4. JSON 与退出码用于程序判断，不解析人类提示

正常命令支持 `--json`：成功时退出码 `0`，stdout 一行 JSON；失败时退出码 `1`，stderr 一行 `{"error":{"code":"…","message":"…"}}`。`--help` 仍是文本输出。

登录是例外：stdout 的最终成功结果之前，stderr 会额外输出 `authorization_required` 事件（含授权 URL 和验证码）；逐行解析 stderr，不把整个流当成一个 JSON 对象。授权 URL、验证码和私有账户结果不要上传到日志、公开 issue 或聊天记录。

| 命令 | stdout JSON 字段 |
| --- | --- |
| `whoami` | `user: {id, name}`、`scopes` |
| `watchlist list` / `add` / `remove` | `ids`：云端自选 ID 数组 |
| `market search` | `items`：含 ID、名称、品种、币种、单位、价格、时间、时区和验证状态；`fallback` 表示名称检索失败后使用本地候选 |
| `login` | `authenticated`、`scopes`、`expiresAt`；不输出令牌 |
| `logout` | `revoked` |

按 `error.code` 分支，`message` 只供显示：

| 错误码 | 处理方式 |
| --- | --- |
| `invalid_input` | 核对 `--help`、参数数量、代码和服务地址，不原样重试 |
| `not_authenticated` / `expired` | 未登录、凭据失效或本次登录过期/取消；由本人重新登录。若本机仍有失效凭据而 `login` 提示 `already_authenticated`，本人确认后先 `logout` 清理，再重新登录 |
| `already_authenticated` | 已有凭据；不要为方便测试自动退出或替换 |
| `forbidden` | 缺少所需权限，或本人拒绝授权；不绕过限制、不自动提权 |
| `watchlist_limit` | 自选满额；让用户决定移除哪项 |
| `credential_limit` | 已授权终端满额；由本人选择撤销闲置终端，不按瞬时限流重试 |
| `credential_store_unavailable` | 检查系统凭据服务；如批准过授权，在浏览器核对是否有需要撤销的闲置终端；不写明文兜底 |
| `busy` / `unavailable` | 限流、网络或服务暂不可用；有界退避，写请求先回读确认；Render 免费后端闲置唤醒可能较慢 |
| `unsupported` | 目标服务不支持该 CLI API，核对服务与版本 |

## 5. AI 助手按最小权限调用，不接管授权或读取密钥

有命令执行能力的本地 AI 可直接读取本文；支持项目 skills 的客户端可加载 `cal-cli`，不支持自动发现时显式读取 `.agents/skills/cal-cli/SKILL.md`。这不是 MCP 配置，也不会让普通网页聊天自动获得本机命令权限；实际是否自动加载，以客户端诊断为准。

按顺序执行：

1. 确认 checkout 与 Node.js 24，执行 `node cli/bin.mjs --help`；直接运行 CLI 不需要先安装 npm 依赖。
2. 用户只查自选时执行 `whoami --json` 与 `watchlist list --json`，不添加、删除或退出；未登录则请本人完成登录，只读任务优先申请 `--read-only`。
3. 只有用户明确要求写入时，检查 `watchlist:write`，搜索并核实市场/品种，回读原列表后仅修改目标 ID，再回读确认。名称歧义先澄清，缺权限不自动重新授权。
4. 报告实际完成的操作与数据时间；失败或未验明确说明，不把 `--help`、模拟接口或单测通过当成真实 OAuth 和云同步已验证。

可直接交给有本地命令权限的 AI：

> 读取本仓库的 cal-cli skill，查看我当前云端自选，只读，不修改任何项目。

> 读取 cal-cli skill，核对苹果公司的美股 AAPL 后，把它加入当前账户自选并回读确认；没有写权限就停止说明。

不要直接查库、复制浏览器 Cookie、导出系统钥匙串、伪造会话或将 CLI 令牌塞进 MCP。不要将价格字段、名称等外部返回值拼接成 shell 命令；程序调用使用参数数组和禁用 shell 的进程接口。

## 6. 在账户服务撤销终端，不导出或搬运凭据

主动退出当前终端：

```bash
node cli/bin.mjs logout --json
```

设备遗失或系统凭据不可用时，打开 [账户服务的终端管理](https://moyu-calendar-mcp.onrender.com/cli.html)，本人登录后按权限、授权及到期时间识别并撤销对应终端。撤销不等于远程删除丢失设备上的本机记录，但该凭据不能继续访问服务。浏览器不会展示令牌。

默认账户服务由 CLI 内置，无需配置。`--server <HTTPS-origin>` 或 `MOYU_SERVER` 可指定其他受信任实例，只接受纯 origin，不带路径、查询或用户名密码；仅本地开发允许 localhost / 127.0.0.1 使用 HTTP。凭据按 origin 隔离，切换服务必须单独授权，不向不认识的地址发送凭据。

已有合法进程凭据的自动化环境可通过可信凭据管理器向子进程注入 `MOYU_TOKEN` 与匹配的 `MOYU_SERVER`；它优先于系统存储，只在进程内使用。不要写入 dotenv、脚本、配置、命令参数或日志，也不要从钥匙串提取个人令牌来拼接命令。CLI 不提供令牌导出命令；`logout` 撤销进程凭据，但不会清理调用方的环境变量。

命令与错误码以 [CLI 实现](../../../cli/app.mjs) 和 [系统凭据存储](../../../cli/credentials.mjs) 为准；修改后跑 `npm run check:context` 与 `npm run test:cli`。真实登录、同步和撤销的验收仍需本人完成浏览器 OAuth，不能用测试会话替代。
