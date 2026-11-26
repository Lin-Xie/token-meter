# Token Meter

Real-time and historical token usage sidecar panel for [Antigravity](https://antigravity.google/) — zero dependencies, 100% local and read-only.

面向 [Antigravity](https://antigravity.google/) 的本地 Token 用量监控侧边栏插件，零第三方依赖，纯本地只读解析。

## 功能特性

- **当前会话监控**：实时统计总消耗、未命中输入、缓存读取、输出及缓存命中率
- **上下文水位与压缩**：自动推断当前模型窗口上限（支持手动切换 `128K`–`2M`），高水位提醒并标记 `/compact` 压缩前后变化
- **多模型与子智能体下钻**：自动拆分多模型消耗，汇总子智能体与 Swarm 成员用量并支持点击跳转
- **SVG 趋势图**：支持「每轮消耗」与「上下文水位」双视图切换
- **历史统计（1d / 7d / 30d）**：今日分时趋势、多日趋势与命中率叠加、模型占比及高消耗会话 Top 10
- **Codex CLI 统计（可选）**：自动识别本地 Codex 调用与配额，无相关数据时自动隐藏

## 安装与卸载

需要 **Node.js >= 20**。

### 一键安装（推荐，跨平台）

```bash
# 安装或更新
npx github:Lin-Xie/token-meter

# 卸载
npx github:Lin-Xie/token-meter uninstall
```

安装完成后，在 Antigravity 右侧边栏 `+` 菜单中选择 **Token Meter** 即可打开。

### 手动安装（Git / ZIP）

将仓库放入 Antigravity 插件目录，确保目录下直接包含 `plugin.json`：
- **macOS / Linux**：`~/.gemini/config/plugins/token-meter`
- **Windows**：`%USERPROFILE%\.gemini\config\plugins\token-meter`

> Windows 手动安装需将 `sidecars/token_panel/sidecar.json` 中的 `"command": "node"` 改为 `"node.exe"`；使用上方 `npx` 安装会自动配置。

## 说明与测试

- **隐私**：纯本地只读解析日志，不发起任何网络请求，不上传对话内容。
- **测试**：在仓库根目录执行 `npm test`。

## License

[MIT](./LICENSE) © 2026 Lin-Xie
