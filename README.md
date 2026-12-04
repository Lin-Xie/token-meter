# Token Meter

Real-time and historical token usage & cost estimation sidecar panel for [Antigravity](https://antigravity.google/) — zero third-party dependencies, 100% local transcript parsing.

面向 [Antigravity](https://antigravity.google/) 的本地 Token 用量与费用估算侧边栏插件，零第三方依赖，纯本地只读解析对话日志。

## 功能特性

- **当前会话监控与费用估算**：实时统计总消耗、未命中输入、缓存读取、输出、缓存命中率，并基于内置与自定义参考单价实时计算等效费用（单价统一按 USD / 1M tokens 配置）
- **多币种与每日汇率更新**：支持顶栏 `$/¥` 快捷切换，默认按本地日期每日自动请求免 Key 公开汇率接口（USD → CNY）并本地缓存；可在 `⚙` 设置中随时关闭自动更新、手动覆盖汇率或一键刷新
- **上下文水位与组成**：优先显示 Antigravity 提供的当前上下文估算值、窗口上限和分组；点击「上下文组成」展开详情，点击中文分组名称可切换原名。支持手动切换上限 `128K`–`2M` 和高水位提醒；宿主数据不可用时，水位回退到最近一次调用的日志数据，组成分组不显示
- **上下文趋势与压缩**：趋势图使用日志中的各轮上下文水位，并标记 `/compact` 压缩前后变化；与宿主提供的实时快照口径可能不同
- **多模型与子智能体下钻**：自动拆分多模型消耗与费用，按各自实际模型汇总子智能体与 Swarm 成员用量/费用并支持点击跳转；遇到未收录模型时标记「未定价」并支持面板内一键补录单价
- **SVG 趋势图**：当前会话支持「每轮用量 / 每轮费用 / 上下文水位」三视图；历史统计支持「用量 / 费用」切换与命中率折线叠加
- **历史统计（1d / 7d / 30d）**：今日分时趋势、多日趋势、模型分布及高消耗会话 Top 10（全链路含估算金额）
- **外部 CLI / MCP 独立计费（可选）**：内置 Codex CLI 适配器并支持通用 MCP 响应 `usage` 自动嗅探（兼容 OpenAI / Anthropic / Gemini 格式），按 Provider 独立渲染卡片并支持缺失 `model` 时绑定默认计费模型

## 安装与卸载

需要 **Node.js >= 20**。

### 一键安装（推荐，跨平台）

#### Windows（PowerShell / CMD 通用）

```powershell
# 安装或更新（使用 npx.cmd 可避免 PowerShell 报「无法加载 npx.ps1」）
npx.cmd --yes github:Lin-Xie/token-meter

# 卸载
npx.cmd --yes github:Lin-Xie/token-meter uninstall
```

#### macOS / Linux

```bash
# 安装或更新
npx --yes github:Lin-Xie/token-meter

# 卸载
npx --yes github:Lin-Xie/token-meter uninstall
```

> - Windows PowerShell 默认执行策略会拦截 `npx.ps1`，使用 `npx.cmd` 可直接绕过，无需修改系统执行策略。
> - 如果本机未安装 Git 或 `github:` 拉取较慢，可直接通过压缩包地址免 Git 安装或卸载（macOS / Linux 将 `npx.cmd` 改为 `npx`）：
>   - 安装：`npx.cmd --yes https://github.com/Lin-Xie/token-meter/archive/refs/heads/main.tar.gz`
>   - 卸载：`npx.cmd --yes https://github.com/Lin-Xie/token-meter/archive/refs/heads/main.tar.gz uninstall`

安装完成后，在 Antigravity 右侧边栏 `+` 菜单中选择 **Token Meter** 即可打开。

### 手动安装（Git / ZIP）

将仓库放入 Antigravity 插件目录，确保目录下直接包含 `plugin.json`：
- **macOS / Linux**：`~/.gemini/config/plugins/token-meter`
- **Windows**：`%USERPROFILE%\.gemini\config\plugins\token-meter`

> Windows 手动安装需将 `sidecars/token_panel/sidecar.json` 中的 `"command": "node"` 改为 `"node.exe"`；使用上方 `npx` 安装会自动配置。

## 说明与测试

- **上下文数据口径**：实时组成来自 Antigravity 本机语言服务的内部状态流，属于宿主估算而非精确计费数据；分组按宿主提供的名称和顺序展示，各分组百分比以宿主估算的已用量为分母。手动设置上限优先于宿主上限；自动模式下缺少宿主上限时按模型推断。实时快照不加入 1 天 / 7 天 / 30 天历史累计用量或费用。
- **可用性**：只在面板可见且位于当前会话页时订阅；切换会话、隐藏面板或进入历史/设置页时停止旧订阅。连接中断时隐藏旧组成，有限次数重试后停止；返回面板或重新打开时可再次尝试。无法继续时面板显示错误类别；单个响应帧上限为 16 MiB，超限时显示帧的声明大小并停止订阅。宿主未提供分组时不显示组成；内部接口可能随 Antigravity 更新变化。
- **隐私**：
  - 对话与 Codex 日志在本地只读解析。实时组成通过本机回环地址访问语言服务，使用宿主提供的认证信息；状态流可能包含对话正文，但插件只向面板传递筛选后的上下文统计字段，不主动保存或上传原始响应，也不为组成新增历史文件。无法保证宿主或系统其他组件不记录网络诊断。
  - 插件已有的费率配置及历史用量索引会写入本地文件。
  - **可选汇率更新**：默认每日最多向免 Key 公开汇率 API（`open.er-api.com`，失败备选 `frankfurter.app`）发起一次纯只读 `USD → CNY` 汇率查询，不携带任何本机或对话信息；断网时自动沿用上次缓存或默认汇率 `7.2`，也可在面板 `⚙` 设置中随时关闭自动更新改为纯离线手动汇率。
- **测试**：在仓库根目录执行 `npm test`（Windows PowerShell 可用 `node --test tests/*.test.mjs`）。

## License

[MIT](./LICENSE) © 2026 Lin-Xie
