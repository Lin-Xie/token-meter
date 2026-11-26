# Token Meter

An Antigravity sidecar plugin for real-time per-turn and cumulative token analytics, context watermark tracking, `/compact` checkpoints, multi-model breakdowns, subagent/swarm drill-downs, `1d`/`7d`/`30d` cross-conversation history trends, and optional Codex CLI stats — zero third-party dependencies, 100% local and read-only.

一款面向 Antigravity 的 Token 用量统计侧边栏插件。零第三方依赖，纯本地只读解析日志，支持当前会话实时监控与跨会话历史趋势分析。

## 功能特性

- **当前会话实时监控**
  - 总消耗、未命中输入（Uncached Input）、缓存读取（Cache Read）、输出（Output）及缓存命中率
  - **上下文水位条**：自动根据当前模型推断窗口上限（支持手动切换 `128K` / `200K` / `500K` / `1M` / `2M`），达到 60% / 80% 时显示提醒，支持 `/compact` 压缩前后上下文对比标记
  - **多模型拆分**：单对话切换多个模型时自动展示分模型用量与命中率
  - **子智能体 / Swarm 下钻**：递归汇总 `invoke_subagent` 与 Swarm 成员消耗，点击可直接跳转对应子对话
  - **SVG 交互式趋势图**：支持「每轮消耗堆叠柱状图」与「上下文水位折线图」切换
- **历史统计（1d / 7d / 30d）**
  - 本地增量索引缓存（`usage-index.v1.json`），支持今日每小时趋势与 7 天 / 30 天每日趋势（可叠加命中率折线）
  - 模型分布占比条、按父子会话去重合并的高消耗会话 Top 10（避免重复统计）
- **Codex CLI 统计（可选）**
  - 自动识别 `codex-cli` / Codex MCP 调用与 `~/.codex/sessions` 独立会话增量及配额（`rate_limits`）
  - 未检测到 Codex 调用且无本地配额数据时自动隐藏相关卡片，保持界面整洁

## 环境要求

- [Antigravity](https://antigravity.google/)（支持 Sidecar 插件）
- **Node.js >= 20**（插件本体与测试均基于 Node.js 内置模块，无需 `npm install`）

## 安装指南

### 方式一：`npx` 一键安装（推荐，跨平台）

无需手动建目录或克隆仓库，安装脚本会根据系统自动配置 Sidecar 启动命令（Windows 为 `node.exe`，macOS/Linux 为 `node`）：

```bash
# 安装或更新（默认安装到 ~/.gemini/config/plugins/token-meter）
npx github:<YOUR_GITHUB_USER>/token-meter

# 卸载
npx github:<YOUR_GITHUB_USER>/token-meter uninstall

# 指定自定义安装目录（可选）
npx github:<YOUR_GITHUB_USER>/token-meter --target /path/to/plugins/token-meter
```

### 方式二：Git 克隆安装

将本仓库克隆到 Antigravity 全局插件目录 `~/.gemini/config/plugins/token-meter` 下即可自动发现生效：

#### macOS / Linux

```bash
mkdir -p ~/.gemini/config/plugins
git clone <YOUR_REPO_URL> ~/.gemini/config/plugins/token-meter
```

#### Windows (PowerShell)

```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
git clone <YOUR_REPO_URL> "$env:USERPROFILE\.gemini\config\plugins\token-meter"
```

> **Windows 手动安装提示**：如未使用 `npx` 安装，请在克隆后运行一次 `node bin/install.mjs`（或手动将 `sidecars/token_panel/sidecar.json` 中的 `"command": "node"` 改为 `"node.exe"`）。

### 方式三：手动下载 ZIP 安装

1. 下载本仓库压缩包并解压，将目录重命名为 `token-meter`。
2. 放入对应系统的插件目录：
   - macOS / Linux：`~/.gemini/config/plugins/token-meter`
   - Windows：`%USERPROFILE%\.gemini\config\plugins\token-meter`（Windows 手动解压需将 `sidecars/token_panel/sidecar.json` 中的 `"command"` 改为 `"node.exe"`）
3. 确认目录下直接包含 `plugin.json`（避免多套一层目录）。
4. 在 Antigravity 右侧边栏 `+` 菜单中选择 **Token Meter** 打开面板（或在 Customizations 页面确认插件已启用）。

### 更新与卸载

- **更新**：重新执行 `npx github:<YOUR_GITHUB_USER>/token-meter`，或在插件目录执行 `git pull`（若已开启侧边栏，重新打开或重启插件即可加载最新版本）。
- **卸载**：执行 `npx github:<YOUR_GITHUB_USER>/token-meter uninstall`，或在 Antigravity Customizations 页面禁用/移除，也可直接删除 `~/.gemini/config/plugins/token-meter` 目录。

## 隐私与本地数据路径

- **100% 本地只读**：所有统计均在本地通过增量读取对话日志计算，不会发起任何外部网络请求，也不会上传任何对话内容。
- **日志自动发现顺序**：
  1. `ANTIGRAVITY_EXECUTABLE_DATA_DIR`（由 Antigravity 宿主自动注入）
  2. `ANTIGRAVITY_APP_DATA_DIR`
  3. `~/.gemini/*/brain/`
- **Codex 日志路径**：优先读取 `CODEX_HOME`，默认回退至 `~/.codex/sessions`。
- **历史索引存储**：保存在 Antigravity 分配的插件持久化数据目录（如 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` / `PLUGIN_DATA`），默认回退至 `~/.gemini/antigravity/plugin_data/token-meter/usage-index.v1.json`。

## 目录结构

```text
token-meter/
├── plugin.json                        # Antigravity 插件清单
├── package.json                       # Node 版本声明、bin 入口与测试脚本
├── bin/
│   └── install.mjs                    # 跨平台 npx 一键安装 / 卸载脚本
├── assets/
│   └── logo.svg                       # 插件图标
├── sidecars/
│   └── token_panel/
│       ├── sidecar.json               # Sidecar 启动配置（跨平台 node）
│       ├── package.json               # ESM 模块配置
│       ├── main.mjs                   # Sidecar HTTP/API 入口
│       ├── transcript.mjs             # 实时对话日志增量解析与 Codex 统计
│       ├── history.mjs                # 跨会话历史增量索引与聚合
│       ├── index.html                 # 面板页面结构
│       ├── styles.css                 # 主题自适应样式
│       ├── app.js                     # 前端状态与轮询渲染
│       └── charts.js                  # SVG 图表绘制
└── tests/
    ├── install.test.mjs               # npx 安装/卸载脚本单元测试
    ├── transcript.test.mjs            # 实时解析与跨平台路径单元测试
    └── history.test.mjs               # 历史索引与防重复计数单元测试
```

## 开发与测试

```bash
npm test
# 或直接运行
node --test tests/*.test.mjs
```

## License

[MIT](./LICENSE) © 2026 Lin-Xie
