# 摸鱼日历

**摸鱼日历把多地区假期、工作日计算、多时区时钟和金融自选放在一个轻量网页里，并提供公开只读 MCP 与独立授权 CLI。** 不登录也能查日历和搜索行情；邮箱密码或 GitHub 登录后可同步个人自选，账户能力不会暴露给公开 MCP。

| 你想做什么 | 入口 |
| --- | --- |
| 打开日历 | [GitHub Pages](https://advence-liz.github.io/cal/) · [Render](https://moyu-calendar.onrender.com/) |
| 了解日历、行情、MCP 与 CLI | [公开使用指南](https://advence-liz.github.io/cal/guide.html) |
| 让 AI 查假期或算工作日 | [接入只读 MCP](#用-mcp-查假期和算工作日) |
| 在终端或通过本地 AI 管理个人自选 | [CLI 安装、授权与集成指南](.agents/skills/cal-cli/SKILL.md) |
| 换电脑、首次开发 | [初始化与安装](.agents/skills/cal-setup/SKILL.md) |
| 修改与验证功能 | [开发、测试和 UI 验收](.agents/skills/cal-development/SKILL.md) |
| 发布或回滚 | [GitHub Pages 与 Render](.agents/skills/cal-release/SKILL.md) |
| 维护假日、宜忌或行情 | [数据与自动任务维护](.agents/skills/cal-maintenance/SKILL.md) |

项目维护知识都在仓库内，AI 从 [CLAUDE.md](CLAUDE.md) 按场景进入；不依赖作者电脑的 memory、个人 skills 或公司 MCP。

## 日历、行情与 AI 接入各有明确边界

| 能力 | 可以做什么 | 使用边界 |
| --- | --- | --- |
| 假期与工作日 | 多地区法定假期、调休补班、拼假、区间工作日与前后推算 | 以选择器注明的地区范围和已收录年份为准，不代表全球全覆盖 |
| 多时区时钟 | 同时对比多个时区，独立于假期地区切换 | 时区不等于假期口径；农历宜忌不代表海外当地假期 |
| 行情与个人自选 | 搜索股票、ETF，查看指数、贵金属、国债收益率等指标；游客本机自选或账户云同步 | 报价可能延迟，国债与 USD/CNH 为日频参考，不是交易或投资建议 |
| 汇率计算 | 首页按金额换算主要货币，默认币种范围跟随时钟时区（默认跟随假期地区），可手动调整 | 采用 Currency API 日频参考快照（最新已发布且不超过 48 小时），非实时换汇价；离线、快照超过 48 小时或更新失败时暂停换算 |
| MCP 与 CLI | MCP 查公开日历；CLI 搜索行情并按授权管理云端自选 | 无内置聊天模型；个人写操作需本人明确批准权限 |

## 两个网页入口都能离线使用

两个站点使用同一套前端和假期数据，不依赖 MCP 后端。首次联网访问并成功缓存后，已缓存的页面和数据可离线使用。

**静态/API 分离的目标契约（新实现待本地与线上验证）：** 日历及 `market.html`、`cli.html` 等网页只由 Render Static Site `moyu-calendar.onrender.com` 与 GitHub Pages 托管；Node `moyu-calendar-mcp.onrender.com` 只提供 `/api/*`、`/mcp`、`/health` 和安全的旧网页跳转，不 serve 静态文件。默认保持免费；后端冷启动不阻塞网页壳，账户 API 调用可等待后端唤醒。部署与验证步骤见 [发布契约](.agents/skills/cal-release/SKILL.md#5-静态站承载网页与同源账户后端只提供-api-与-mcp默认免费)。

## 自选可本机使用，云同步与 MCP 共用一个后端

市场行情页可在「全部行情」中添加或取消品种，再切回「只看自选」。游客自选保存在当前浏览器；云同步支持邮箱密码和本项目专属 GitHub OAuth App，账户数据保存在独立 Neon PostgreSQL。它与公开只读 MCP 共用一个后端进程，但不向 MCP 暴露账户数据，也不与其他项目共用账户数据。首次登录不会自动覆盖或合并，用户可明确导入本机自选；退出后恢复游客列表。

从首页或行情页右上角账户菜单注册或登录。密码为 12–128 个字符；注册时邮箱仅作为登录标识，尚未验证邮箱所有权，也不发送邮件。请保存一次性展示的五个恢复码：忘记密码可使用其中一个重置，或显式通过 GitHub 证明拥有同一已验证邮箱，再确认设置新密码并绑定该 GitHub 身份；不能仅凭同邮箱自动登录或合并账号。重置会撤销旧浏览器会话、CLI 凭据和已批准的待兑换授权，并作废旧恢复码及找回证明；随后须重新登录。恢复码可在登录后输入当前密码重新生成，云端自选不受重置影响。没有恢复码且无法通过 GitHub 证明邮箱归属时，当前不提供邮件或人工兜底找回；Passkey 尚未实现。

按上述目标契约，`account-config.json` 的 `origin` 应指向 Render 静态站 `https://moyu-calendar.onrender.com`，GitHub Pages 的登录入口也引导到该静态站；设为 `origin: null` 可禁用云同步入口，仍可使用本机自选。Render 静态站将 `/api/*` 同源 rewrite 到后端 `/api/*`，OAuth 状态与会话 HttpOnly Cookie 保留在静态站同源，前端不使用跨站 Cookie。旧后端域名的浏览器登录 Cookie 不迁移，用户需要重新登录；既有 CLI token 与 MCP URL 保留。OAuth 回调、代理与迁移的完整契约和待验项统一见 [账户发布契约](.agents/skills/cal-release/SKILL.md#5-静态站承载网页与同源账户后端只提供-api-与-mcp默认免费)，不代表实现或发布已经完成。

## 管理员仅通过已验证的 GitHub 身份授予权限

管理员入口位于登录后的账户菜单，后台页面为 `admin.html`。一期支持用户列表与统计、禁用/解禁普通用户、撤销浏览器与 CLI 授权、查看操作审计；不提供删除用户、查看密码或恢复码、模拟用户登录、授权其他管理员等能力。管理接口仅接受真实同源浏览器会话，并在后端逐次校验管理员身份、Origin 与账号标识；公开 MCP 和 CLI token 不能访问管理后台。

在后端的平台配置中设置 `CAL_ADMIN_GITHUB_ID` 为管理员的 GitHub 数字 ID（不是用户名），并设置 `CAL_ADMIN_EMAIL` 为正确邮箱；两项缺一会拒绝启动，均未配置则默认无人有管理权限。管理员必须在本次会话通过 GitHub 登录，GitHub 返回的已验证邮箱、本项目已验证的账号邮箱与配置邮箱须一致，同时当前账号仍绑定配置的 GitHub ID。服务端为符合条件的新 GitHub 会话保存登录来源证明；不能凭客户端标记、历史绑定或旧会话推断权限。配置 ID 必须为有效正整数，邮箱必须有效，并需要完整账户服务配置；不要把签名密钥或 OAuth secret 写进仓库。邮箱密码登录仍可使用个人功能，但不会获得管理权限；仅凭同邮箱注册同样不会获得权限。

禁用用户会撤销其现有会话、CLI 凭据和已批准的待兑换授权，但保留用户与自选数据；禁用状态下，即使成功重设密码也不能登录。解禁不会恢复旧授权。管理员不能通过后台禁用自己或撤销自己的会话。每次管理写操作与审计记录在同一数据库事务中提交，等待锁期间也会重验管理员的会话与当前身份。

自选单项修改、批量导入和 CLI 写入都必须携带服务端取得的凭据证明；事务取得用户锁后重新校验会话或 CLI 凭据的归属、有效期及写权限，并锁住凭据行。已通过入口初验、但尚未完成锁内校验的旧请求，不能在授权撤销后继续写入；已完成锁内校验的事务可先提交，撤销等待它结束。管理员撤销与单个 CLI 凭据撤销都遵循这一提交顺序，不把“撤销后新请求被拒绝”当成完整的并发保障。

上述功能描述对应源码；生产是否启用须核对实际部署及平台配置，不代表已上线。

## 流量统计默认关闭，报表只对真实管理员开放

轻量第一方统计复用本项目的 PostgreSQL 与后端，不引入第三方统计服务或付费资源。只有生产后端显式设置 `CAL_ANALYTICS_ENABLED=true` 才启用；缺省关闭，开发环境不采集，需要完整账户数据库配置。此处描述源码能力，不代表已部署、已开启或已有历史数据。

| 口径与边界 | 实现 |
| --- | --- |
| 统计什么 | 首页、行情和指南的页面进入及 bfcache 返回；日期、品种、hash 等状态变化不增加 PV，后台与 CLI 不采集 |
| 如何计算 UV | 随机浏览器 UUID；数据库只保存其 SHA-256 摘要，不关联登录账户；区间 UV 直接去重，不累加每日 UV |
| 不采集什么 | 不上报账号、邮箱、IP、User-Agent、查询参数或完整来源 URL；来源仅为外部域名；请求不携带 Cookie 或授权头 |
| 何时跳过 | DNT / GPC、开发与非指定生产站点、未开启、缺少安全随机数、请求失败或达到限额；不影响日历使用 |

浏览器 UUID 保存于本机 localStorage，不可用时仅在当前文档内复用。清除存储、更换浏览器、设备或站点 origin 都可能计为新访客，因此 UV 是浏览器标识数而非真实人数；Render 与 Pages 的存储互不共享。统计可能漏记，也无法保证排除机器人；不据此宣称符合任何特定隐私法规。访客可通过 DNT / GPC 停止采集。

管理员从后台进入 `analytics.html`，查看区间总 PV/UV、每天 PV/UV、热门页面与来源域名。报表复用当前 GitHub 登录、正确已验证邮箱和会话来源证明，不开放访客记录，也不增加共享 Token。`ANALYTICS_DISABLED` 表示明确未启用，`ANALYTICS_UNAVAILABLE` 表示暂不可用；界面分别提示，不伪造零数据，也不因偶发 503 要求重新配置正常环境。503 本身不能证明故障是冷启动。

日期仍从数据库的北京时间时钟取得；整份统计由一条 `MATERIALIZED` SQL 聚合，复用同一范围的数据，不累加各维度 UV。只有可分类的临时读取故障最多重试一次，并使用新连接；写入、确定性 SQL 错误和未知故障不自动重试。失败连接丢弃，已借出连接监听 socket 错误；从排队取得连接起计入总截止，迟到连接不执行 SQL 并回收。日志只记阶段、规范化安全错误码和尝试次数，不记查询、账号、凭据或原始错误消息。

日期统一为 `Asia/Shanghai`，范围仍为今天及前 89 个自然日。统计启动执行一轮最多 10,000 行的清理；之后由生产账户服务的低频维护清理过期数据，不再使用每小时定时器唤醒数据库。历史积压可能需多轮处理，报告始终不含过期日期。

共享限额为每分钟 600 次、北京时间每天 2,000 次、每访客每分钟 30 次；重试也计入限额，拒绝时回滚此前计数。事件 ID 唯一约束防重记。浏览器最多两个在途事件，每事件最多两次尝试，不积压队列；后端最多两个统计操作，SQL 2 秒、写入和清理 8 秒、读取含重试共 12 秒截止，真实在途工作仍占用并发槽，进程关闭总截止为 15 秒。

## 存储治理优先保住账号与自选，容量压力只降级统计

生产账户服务启动及正常 API 请求按需触发维护；共享清理时间独立于容量采样时间，完整清理最多每天一轮，不添加保活或五分钟数据库轮询。每张表每轮最多五批、每批 1,000 行，使用共享事务锁、行锁跳过和 8 秒总截止；失败不会把清理时间标成成功。清理只覆盖过期会话、OAuth 状态、CLI 授权、临时恢复证明、过期限流计数、180 天以前的管理审计及过期统计数据；不删除用户、身份绑定、自选或有效恢复码，有效授权保持原有效期。

| 治理预算与状态 | 行为 |
| --- | --- |
| 默认库预算 512 MiB、统计预算 100 MiB | 保守治理阈值，不是 Neon 免费配额；统计预算包含明细、限流及覆盖标记的分配空间和索引 |
| 库预算使用率达到 60% | 返回 `warning` 并记录状态变化日志 |
| 达到 70% | 统计日限额降至 500 次 |
| 达到 80%，或统计达到自身预算 | 暂停新增统计，保留历史报表读取；不关闭账户服务 |
| 已知采集受限 | 保存日期覆盖标记与持续容量暂停区间；报表标注统计不完整，不把零条记录当成零访问量 |

`/api/admin/storage` 复用真实管理员会话，提供分配空间、治理预算、采样时间和状态；公开配置只提供是否允许采集，不公开库大小。容量在日限额计数的第 1、101、201…次请求抽查，因此阈值可能有少量采样间隔内的超出，不是数据库硬配额。`CAL_DB_STORAGE_BUDGET_BYTES`、`CAL_ANALYTICS_STORAGE_BUDGET_BYTES` 可通过平台设置为正整数字节数；应根据实际控制台剩余额度保守设置，不能把其他分支、恢复历史、CU-hours 或传输用量当成已由 PostgreSQL 指标覆盖。

删除与普通 VACUUM 不保证分配空间立即缩小，因此暂停可能在清理后继续存在。恢复路径是：管理员检查 Neon 实际剩余容量与膨胀，再通过平台调整治理预算并重新部署，启动会重新采样；预算调高后的恢复已有回归覆盖。确需压缩时另行安排有余量和维护窗口的操作，不自动执行会锁表并需要额外空间的 `VACUUM FULL`，不删除有效历史来强行恢复。计算和流量额度仍须看 Neon 平台指标，不能把分支逻辑大小冒充完整平台用量。

### 管理后台分开展示治理预算、平台逻辑大小与账号预测

管理员页面提供数据库预算、统计预算、采样状态和时间；`/api/admin/operations` 的 Neon 采样使用只限日历项目的 `CAL_NEON_API_KEY`、`CAL_NEON_PROJECT_ID`，共享租约控制最多每天一次请求驱动采集，不添加保活动作。API 失败保留旧采样并标记过期，未知计划不套用 Free 的口径。Neon 分支逻辑大小不包含全部恢复历史，不是账单存储；Free 不开放完整计算/流量历史 API，后台明确显示不可用而非零。

`/api/admin/capacity` 汇总账号、身份、自选、有效或待清理会话、恢复码及 CLI 授权相关表和索引的分配空间，在管理员读取时保存当天样本、保留 90 天。至少 100 个真实用户才采用人口平均占用校准；此前使用 10,000 用户临时 PostgreSQL 的普通/重度模型参考，不把小样本固定表开销线性外推。估算预留统计预算与膨胀空间，不是性能保证；2 万注册用户是保守规划目标，而非硬上限。所有运营接口复用真实管理员鉴权，数据不写浏览器缓存。安装本地 Docker 和项目依赖后，运行 `npm run benchmark:storage` 可重做三个 10,000 用户模型；它只创建并清理临时 PostgreSQL，不读取平台配置或生产数据。

### 每日告警只发布通用提示，不公开私有运营数据

`Check calendar operations` 工作流只在默认分支每日及手动运行，3 分钟截止。仓库 Secrets 需配置项目限定的 `NEON_API_KEY` 与日历专属 `CAL_DATABASE_URL`；数据库探针固定日历端点和 `calendar` 库，TLS 验证、只读事务、8 秒截止，仅查询空间指标。读取数据库治理预算的 60% 阈值/统计预算，以及 Neon 逻辑大小阈值；告警通过同一个 GitHub bot issue 创建、更新或恢复关闭，不公开字节数、账号统计、密钥或平台标识。采样失败不会误关闭告警，不重试写操作、不自动升级付费计划。调整治理预算后须同步核对工作流的告警阈值。

免费计划的 API 限制依据 [Neon 官方消费指标说明](https://neon.com/docs/guides/consumption-metrics)。真实 GitHub 管理员登录仍需账户本人完成，不能用本地测试证明或伪造生产会话替代。

## 用 CLI 管理云端自选，AI 调用也遵守同一授权

**CLI 使用独立、可撤销的终端授权，不复制浏览器登录态。** 首次使用需要 Node.js 24、仓库源码及 macOS 钥匙串或 Linux Secret Service；直接运行 CLI 无需安装 npm 依赖，尚未发布 npm 包，不使用 `npx moyu` 安装。

在当前仓库根目录运行：

```bash
node cli/bin.mjs --help
node cli/bin.mjs login --read-only
node cli/bin.mjs whoami --json
node cli/bin.mjs watchlist list --json
```

搜索行情不需登录；添加或移除云端自选需本人批准写权限。可让有本地命令权限的 AI 读取 `cal-cli` skill 后执行，只读请求不获准写入，授权和密码输入仍由本人完成。完整安装、全部命令、JSON/错误码、权限边界和撤销方式统一维护在 [CLI 使用与 AI 集成指南](.agents/skills/cal-cli/SKILL.md)。

## 用 MCP 查假期和算工作日

**MCP 使用 Render 上的公开只读服务。** 在支持 **Streamable HTTP** 的原生或服务端客户端中添加 `https://moyu-calendar-mcp.onrender.com/mcp`，无需 API Key 或 OAuth；端点拒绝携带浏览器 Origin 的请求，不支持网页 JavaScript 直接跨域调用。MCP 服务本身不调用模型；AI 客户端仍按自己的规则计费。

Render 免费实例闲置后，首次 MCP 调用可能要等约一分钟。若客户端启动超时，可等待服务唤醒后重连；已接入过摸鱼日历的用户只需替换现有配置里的 URL。两个日历网站不依赖 MCP，不受影响。

### Codex、Claude Code 和 Gemini CLI 可用一条命令接入

| 客户端 | 命令 |
| --- | --- |
| [Codex CLI](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) | `codex mcp add moyu-calendar --url https://moyu-calendar-mcp.onrender.com/mcp` |
| [Claude Code](https://code.claude.com/docs/en/mcp) | `claude mcp add --transport http moyu-calendar https://moyu-calendar-mcp.onrender.com/mcp` |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | `gemini mcp add --transport http moyu-calendar https://moyu-calendar-mcp.onrender.com/mcp` |

Codex CLI 和同一环境里的 Codex IDE 扩展共享配置。接入后，可在新会话里试一句：**「按沙特阿拉伯金融业的假期安排，2026 年 9 月 24 日到 27 日有几个工作日？」** 结果应为 **2 个（周四和周日）**。

### 网页版、桌面客户端和编辑器也能接入同一个 URL

| 客户端 | 在哪里添加 |
| --- | --- |
| [Claude 网页版 / Desktop](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp) | Customize → Connectors → Add custom connector。填上面的 MCP URL，认证选 **No sign in**。组织账号可能需要管理员先添加。 |
| [ChatGPT](https://developers.openai.com/api/docs/guides/developer-mode) | 打开 [Plugins](https://chatgpt.com/plugins) → `+` → Add custom MCP server。填上面的 MCP URL，认证选 **No authentication**，创建后安装。仅限开放自定义 MCP 的账号或工作区。 |
| [VS Code / GitHub Copilot](https://code.visualstudio.com/docs/copilot/customization/mcp-servers) | 在 Copilot 会话运行 **Chat: Open Customizations** → **MCP Servers** → **Add Server**，选择 HTTP 并填 URL。 |
| [Cursor](https://cursor.com/docs/context/mcp) | 在项目的 `.cursor/mcp.json` 中，向 `mcpServers` 添加命名条目，远程地址字段为 `url`。 |
| [OpenCode](https://opencode.ai/docs/mcp-servers/#remote) | 在项目的 `opencode.json` 中，向 `mcp.servers` 添加命名条目，字段为 `type: "remote"` 和 `url`。 |

<details>
<summary>查看 Cursor 和 OpenCode 配置示例</summary>

Cursor：`.cursor/mcp.json`

```json
{
  "mcpServers": {
    "moyu-calendar": {
      "url": "https://moyu-calendar-mcp.onrender.com/mcp"
    }
  }
}
```

OpenCode：`opencode.json`

```json
{
  "mcp": {
    "servers": {
      "moyu-calendar": {
        "type": "remote",
        "url": "https://moyu-calendar-mcp.onrender.com/mcp"
      }
    }
  }
}
```

已有同名配置文件时合并条目，不要覆盖其他服务。

</details>

### 八个工具都只读，时区和假期地区分开

| 工具 | 参数与用途 |
| --- | --- |
| `list_regions` | 无参数。返回假期地区代码、适用范围、周末规则和已核对的年份。 |
| `get_holidays` | `region`、`year`。返回某地区某年的假期和调休补班，含可识别的原假期日期。 |
| `count_workdays` | `region`、`start`、`end`。按该地区的周末、假期和调休规则计算，包含起止两天。 |
| `add_workdays` | `region`、`start`、`n`。`n` 是 -10,000 到 10,000 的整数，正数往后、负数往前，不计起始日；`n=0` 返回起始日。 |
| `convert_timezone` | `datetime`、`from_tz`、`to_tz`。输入带日期的 ISO 当地时间，返回目标时区的日期时间、UTC 偏移量和同一时刻的 UTC 时间。 |
| `get_local_time` | `time_zones`。一次查看 1–5 个 IANA 时区在同一时刻的当地日期、时间和 UTC 偏移量。 |
| `suggest_leave_plan` | `region`、`start`、`end`、`max_leave_days`。在 1–366 天内（含起止日），用不超过预算的请假天数找含法定假期的最长连休。预算是 0–30 的整数；并列时先选少请假的，再选开始日期较早的。 |
| `find_meeting_windows` | `start`、`end`、`participants`、可选 `duration_minutes`（最短重叠时长，默认 30 分钟）。按第一位参与者的时区查 1–7 天（含起止日），适用 2–4 人。每人分别提供假期 `region` 和 IANA `time_zone`，可自定义同日的 `work_start` 和 `work_end`（默认 `09:00`–`18:00`）。只计算共同办公时段，不查询个人忙闲，也不预约会议。 |

工作日工具用 `YYYY-MM-DD`；从起始年到结果年，每一年都必须有已核对的数据，否则报错，不按普通工作日估算。

时区用 `Asia/Shanghai`、`America/New_York` 等 IANA 名称，不代表适用哪套假期。比如上海的 `2026-07-15T08:30` 在洛杉矶是 `2026-07-14T17:30`（前一天）。遇到夏令时重复的本地时间，用 `2026-11-01T01:30-04:00` 这样的偏移量消歧；不存在的本地时间会报错。
