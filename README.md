# trendshift-hunter

**Quota-Aware Trendshift.io 开源项目自动猎手**（零第三方 npm 依赖，纯 Node.js >= 22 ESM，跨平台支持 Windows / macOS / Linux）。

自动抓取 [Trendshift.io](https://trendshift.io/) 热门开源项目，在你订阅额度**临近重置且有富余**（或手动触发）时，自动筛选最有趣的未读仓库、浅克隆到本地 `sandbox/`、生成深度拆解报告 + 一键试玩脚本 `RUN_DEMO.ps1`，并可选同步到 Google Drive / Obsidian / 本地目录。

---

## 三种平等 Provider 后端（不强依赖 Magpie）

本工具支持以下任意一种或多种后端自由组合，未安装的后端会自动优雅跳过：

1. **官方 CLI 直连（推荐，零反代风险）**
   - **`agy`（Antigravity CLI）**：原生调用 `agy usage` 读取 Gemini / Claude 两个独立周配额池，直接通过 `agy -p` 执行。
   - **`codex`（OpenAI Codex CLI）**：自动检测 `codex`，通过 `codex exec` 执行。
   - **`claude`（Claude Code CLI）**：自动检测 `claude`，通过 `claude -p` 执行。
2. **任意标准 OpenAI 兼容 API（无订阅也能跑）**
   - 在 `config.json` 的 `openaiApis` 中配置 DeepSeek、OpenRouter、OpenAI、Ollama、vLLM 等任意 `baseUrl` + 环境变量 `apiKeyEnv` + `model`。
3. **Magpie 本地网关（可选）**
   - 若本机存在 `~/.config/magpie`，自动读取 `quotas.json` 的周/月重置倒计时与剩余百分比，并通过本地网关转发调用（默认将 Magpie 的 `antigravity` 插件列入 `excludedProviders` 黑名单）。

---

## 快速开始

```bash
git clone <your-repo-url> trendshift-hunter
cd trendshift-hunter

# 可选：复制一份个人配置（不复制也会直接读 config.example.json）
cp config.example.json config.json

# 1. 查看自动检测到的后端、配额倒计时与触发候选
npm run status

# 2. 启动本地可视化 Dashboard（默认监听 127.0.0.1:3845；检测到 Tailscale 网卡时自动同时绑定 Tailscale IP）
npm run ui

# 3. 干跑预览（不调模型、不克隆）
npm run dry-run

# 4. 按配额规则执行一次（仅在有临期富余窗口时触发）
npm run hunt

# 5. 强制立刻执行一次（可指定 --provider 或 --repo owner/repo 深度重跑单个项目）
node --use-env-proxy src/cli.mjs hunt --force --provider agy-claude
node --use-env-proxy src/cli.mjs hunt --force --repo owner/repo

# 6. 生成过去 7 天所有报告的 Top 3 精选周报（自动同步）
npm run digest
```

---

## 定时自动巡检

- **Windows（每小时计划任务）**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install-task.ps1
  ```
- **Linux / macOS（每小时 Cron）**：
  ```bash
  bash ./scripts/install-cron.sh
  ```

---

## 深度模式（两轮核心源码深读 + 沙箱自动纠错 + 多模型交叉评审）

为了追求“少而精”的硬核评测（而非浮于表面的 README 摘要），默认开启 `deepMode` 7 步流水线：
1. **两轮核心源码深读**：第 1 轮读目录树与清单点名 4–6 个核心入口文件；第 2 轮沿着真实代码里的引用再追读 4–6 个底层实现/测试文件（单项目累计读取 10+ 核心源码文件，最高 68K 字符）。
2. **可插拔 Docker 沙箱实跑 + 自动纠错重试**：支持本机 Docker（`local-docker`）或任意远程 SSH 主机（`ssh-docker`），以 `--rm --cpus=1 --memory=900m --pids-limit=256` 一次性限流容器实跑构建/测试；若首次失败，自动由模型诊断日志并修正命令重试（最多 2 轮），把完整排障过程写入报告。
3. **多模型对抗交叉评审（Cross-Review）**：初稿报告与 `RUN_DEMO.ps1` 生成后，自动挑选另一组可用模型（或同模型严审视角）对照真实源码和沙箱日志做事实核查与 PowerShell 5.1 语法加固，产出终稿。

---

## 安全边界

- **用量硬刹车**：任一未过期窗口 `used >= 80%`（`hardStopUsedPercent`）立即跳过，留足余量给日常使用。
- **冷却间隔**：默认两次自动运行至少间隔 `4` 小时（`minHoursBetweenRuns`）。
- **不盲跑远程代码**：只做 `git clone --depth 1` 并生成 `RUN_DEMO.ps1` 试玩脚本，由你确认后再运行。
- **配置与隐私隔离**：`config.json`、`state/`、`reports/`、`sandbox/`、`logs/` 均在 `.gitignore` 中忽略，不会误提交个人路径或记录。
