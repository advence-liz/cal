# 摸鱼日历：项目入口

开发与维护知识随本仓库迁移；不以历史对话、个人 memory 或用户级 skills 为前提。

## 按任务读取对应 skill

| 任务 | 仓库内的权威入口 |
| --- | --- |
| 使用 CLI 登录、搜索行情、读写云端自选或让 AI 调用个人能力 | [cal-cli](.agents/skills/cal-cli/SKILL.md) |
| 换电脑、首次安装、启动失败、检查环境、自维护审计 | [cal-setup](.agents/skills/cal-setup/SKILL.md) |
| 开发功能、修 bug、跑测试、验证 UI 或 MCP | [cal-development](.agents/skills/cal-development/SKILL.md) |
| 提交发布、GitHub Pages、Render、上线验证、回滚 | [cal-release](.agents/skills/cal-release/SKILL.md) |
| 假日、宜忌、lunar.js、行情源、定时任务维护 | [cal-maintenance](.agents/skills/cal-maintenance/SKILL.md) |

正文只维护在 `.agents/skills/`；`.claude/skills/` 是仓库内相对软链接。
若客户端没有自动发现 skill，直接读取上表中的 `SKILL.md`，无需安装个人插件。

## 保持项目可迁移

- 以源码、锁文件和 CI 为当前事实；skills 记录操作步骤与不易从代码推导的约束。
- 将可重复的检查放进脚本或 CI；改变命令或维护链路时，同步更新对应 skill。
- 将业务代码变更放在独立 worktree；已有隔离 worktree 时在其内操作，保留其他人的未提交内容。
- 提交、推送、合并、部署和触发会写数据的远程任务，按本次用户授权执行，不把只读检查当成发布授权。
- 保持默认托管免费；新增付费资源前确认预算。
- 将密钥仅用于当前进程或平台凭据管理，不写进仓库、说明、测试样例或日志。
