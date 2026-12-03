在 Paseo 中为 Antigravity (AGY) 会话提供可配置的上下文自动压缩，支持长任务中途安全刹车续跑与单轮结束兜底压缩。

## 功能说明

- 在 Antigravity 会话输入框旁提供快捷阈值选择器，支持在 `128K`、`200K`、`250K`、`272K`、`400K`、`512K` 之间一键切换或临时关闭自动压缩。
- 提供**上下文设置**页面（也可通过 Command Center 打开），支持自定义阈值（`50K` 至 `1M`）、触发策略开关、防连环压缩冷却时间以及两段独立的多行压缩提示词。
- 默认推荐 `272K` 阈值，用于在长上下文质量衰减和响应变慢前保持上下文精炼，而非等到 AGY 接近 1M 上限时才触发默认压缩。
- 支持英文（`en`）与简体中文（`zh-CN`）界面翻译，自动跟随 Paseo 应用语言切换。

## 工作原理

Antigravity CLI 自带的自动压缩默认接近 1M 上下文窗口上限才触发。本插件通过 AGY 与 Paseo 双层 Hook 协同，在工具调用步骤间隙提前完成压缩并自动续跑：

1. **中途刹车（AGY `PreInvocation` Hook）**：在 Paseo 托管的 AGY 回合中，每次后续模型调用前（`invocationNum >= 1`），脚本 `scripts/agy-pre-invocation-brake.mjs` 会读取当前会话转录文件末尾（最多 256 KB）里最新的 `PLANNER_RESPONSE` token 用量（`input_tokens + cache_read_tokens + output_tokens`）。当用量达到设定阈值且属于 Paseo 托管的前台会话（存在 `PASEO_AGENT_ID`）时，脚本会在 `~/.paseo/plugin-data/paseo-agy-auto-compact/brakes/` 写入刹车标记，并返回 `terminationBehavior: "terminate"` 让当前回合在步骤间隙安全停止。独立终端或桌面端运行的非 Paseo AGY 会话不会受影响。
2. **自动压缩并续跑（Paseo `agent.turn.after` Hook）**：回合停止且 Agent 恢复 `idle` 状态后，Paseo 服务端 Hook 检测到对应的刹车标记，通过 `activeTurnBehavior: "queue"` 和幂等 `messageId` 自动发送 `/compact <续跑提示词>`（遇到瞬时发送失败时自动重试一次），随后写入冷却记录并清理标记。AGY 完成上下文压缩后立即继续执行未完成任务。
3. **回合末兜底与安全保护**：如果一轮正常完成的对话在未触发中途刹车的情况下已超过阈值（且本轮本身不是 `/compact`），Paseo 会自动发送 `/compact`（以及可选的回合末附加提示词）为下一轮腾出空间。按会话记录的冷却时间（默认 90 秒）可防止连环压缩；停用或停止插件时会移除 `brake-hook-active` 状态文件，外部 AGY Hook 会立即放行，不再刹停任务。

## 前置条件与配置

- 需要在 Paseo daemon 主机上已配置 Antigravity CLI（`agy`）Provider 与 Node.js，并运行 Paseo 0.18.2 及以上版本（支持 macOS、Linux、Windows）。
- 回合末兜底压缩在安装后即刻生效。
- 如需启用长任务中途刹车，请前往 **设置 > 插件 > AGY 自动压缩 > 上下文设置** 点击**一键挂载**。仅在用户主动点击后，插件才会将 `scripts/agy-pre-invocation-brake.mjs` 复制到 `~/.paseo/plugin-data/paseo-agy-auto-compact/`，并在 `~/.gemini/config/hooks.json`（或 `$ANTIGRAVITY_GEMINI_DIR/config/hooks.json`）中写入 `paseo-agy-auto-compact` 的 `PreInvocation` Hook 配置。未点击前不会改动 `hooks.json`。

## 设置项、数据访问与限制

- **可配置项**：总开关、快捷档位与自定义阈值（`50K` 至 `1M`）、中途刹车续跑开关、回合末兜底开关、防连环冷却时间（30 秒至 5 分钟）、中途续跑压缩提示词与回合末可选提示词。
- **本地文件读写**：在 `PreInvocation` 期间只读读取当前 AGY 会话转录文件尾部；在 `~/.paseo/plugin-data/paseo-agy-auto-compact/` 下保存同步配置、插件运行标记、刹车标记、冷却记录、后台子 Agent 状态与 Hook 日志；读取 `~/.gemini/config/hooks.json` 检测挂载状态，且仅在点击**一键挂载**时写入。
- **发送到 Provider 的数据**：通过 Paseo daemon API 向当前 Antigravity 会话发送 `/compact` 及用户配置的压缩提示词。插件本身不发起外部网络请求，也不收集遥测数据。
- **已知限制**：中途刹车默认跳过后台 Paseo 子 Agent，避免触发提前完成通知。若连续两次发送续跑指令均失败，刹车标记会保留在磁盘上并记录日志，可手动继续会话。
