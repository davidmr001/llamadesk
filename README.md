# LlamaDesk

llama.cpp 的原生桌面控制台（Tauri 2 + React + Rust）：内置模型下载器（支持 Hugging Face / hf-mirror 镜像），把 `llama-server` 的命令行参数表单化，选好模型点一下就能起服务，实时看日志。

![LlamaDesk](src-tauri/icons-src/app-icon.png)

## 功能

### 下载模型（顶栏「下载模型」）
- **仓库地址可配置**：默认 `https://hf-mirror.com`（国内镜像），一键切换到 `https://huggingface.co`（点击这两个胶囊也会在默认浏览器里打开站点或当前仓库的模型页），也可以填任意兼容 Hugging Face API 的站点。
- **仓库 ID 可搜索下拉选择**：在仓库 ID 输入框里输入模型名（如 `Muse-Glimmer`、`Qwen3`）会调用仓库站点的 `/api/models?search=…` 接口查询 GGUF 仓库，下拉列表显示仓库 ID、下载量与点赞数，支持鼠标点选和 ↑/↓/Enter 键盘选择，选中即填入；留空聚焦会展示热门 GGUF 仓库。也可直接粘贴 `owner/repo` 或整条仓库链接。
- **按仓库 ID 拉文件列表**：如 `meta-models/Muse-Glimmer-1.5-30B-GGUF`；列出全部文件（含大小），可按文件名过滤，一键全选 `.gguf`。
- **访问令牌可选**：gated 仓库填 HF Token，只留在本次会话内存里，不写入配置文件。
- **流式下载**：按文件顺序流式写入 `.part` 临时文件后原子重命名，实时显示总体/单文件进度与速度；支持暂停（保留 `.part`，继续时用 HTTP `Range` 断点续传，跨会话重下同一文件也续传）、取消（清理临时文件）、已存在且大小一致的文件自动跳过；遇到 5xx 或断连自动重试最多 3 次，流中断也保留 `.part`。
- **本机配置与运行评估**：展示本机芯片、统一内存、CPU 核心数、系统版本、下载盘剩余空间；勾选文件后实时估算内存占用（权重 + KV cache + 运行时开销）并给出结论：可以流畅运行 / 可以运行，内存略紧 / 会比较吃紧 / 不建议。同时给出生成速度区间（按芯片内存带宽粗估）、可落地的建议（去掉 mmproj、降低上下文到多少 K、先取消草稿模型、改选仓库里更小的量化等），上下文基准可一键同步到启动配置。
- **下载完一键入配置**：完成的任务行上出现「设为模型 / 设为视觉投影 / 设为草稿」按钮，直接填进「启动服务」配置。

### 启动服务（顶栏「启动服务」）
- **自动发现 llama-server**：每次启动自动扫描 PATH、`/opt/homebrew/bin`、`/usr/local/bin`、`~/llama.cpp/build/bin` 等常见位置；顶栏右侧显示安装状态胶囊——已安装时是绿色「✓ 已安装」按钮（点击带旋转动画重新检测），未安装时显示「重新检测」按钮；支持手动选择二进制。
- **模型管理**：文件选择器或目录扫描（递归 2 层 `.gguf`）；支持把 `.gguf` 直接拖进窗口——主模型 / 含 `mmproj` 的自动归位视觉投影 / 含 `dflash` 或 `draft` 的自动归位草稿模型。
- **自动搭档识别**：选定主模型后，自动填入同目录下的 mmproj 与 DFlash 草稿模型，并把投机类型设为 `draft-dflash2`。
- **表单化参数**（常用在前）：模型、模型别名（`--alias`，第三方客户端的模型 ID）、监听地址、端口、API 密钥（`--api-key`，可一键随机生成并复制）、上下文大小、GPU 层数、Flash Attention、并行槽位、KV cache 精度、推理强度、Top-K / Temperature / Top-P、`--jinja`，以及自由追加的额外参数；**每个参数旁都有 `?` 图标，悬停即显示该参数的作用与取值建议**。
- **等价命令**：随时把表单翻译成可复制的 `llama-server` 命令行。
- **一键启停 + 实时日志**：`start_server` 以子进程方式拉起 llama-server，stdout/stderr 通过 Tauri 事件流回前端；轮询 `/health` 显示 加载中 → 就绪。
- **预设**：保存/载入/删除整套配置；内置三个模板（Muse Glimmer 1.5 · 24GB Mac、编程 Agent · 128K、轻量对话 · 8K）。
- **安全退出**：关闭窗口、Cmd+Q 或菜单退出时，若推理服务仍在运行会先拦截退出，显示「正在关闭推理服务…」；服务退出后给出 30 秒倒计时自动关闭应用，可点「立即退出」或「取消退出，留在应用」（取消后服务保持关闭）。
- **状态持久化**：配置、预设、模型目录写入应用配置目录的 `state.json`。
- **外观与交互**：顶栏右侧胶囊按钮三档切换主题（跟随系统 / 浅色 / 深色，带滑块动画并记住选择），窗口顶部留白区可拖拽移动窗口、双击最大化；卡片入场、按钮悬浮、状态脉冲、日志淡入、进度条流光等轻量动效，并遵循系统「减少动态效果」设置。
- **快捷入口**：复制服务地址、复制 `/v1` 地址、浏览器打开 llama-server 自带 Web UI。

## 使用

```bash
# 准备 llama-server
brew install llama.cpp

# 安装依赖并开发运行
cd llamadesk
pnpm install
pnpm tauri dev

# 打包（产物在 src-tauri/target/release/bundle/）
pnpm tauri build
```

浏览器里没有 Tauri 环境时，前端会退回到内置 mock 后端，方便调 UI：

```bash
pnpm dev   # http://localhost:1420
```

## 目录

- `src/` — React 前端（`types.ts` 类型、`lib.ts` 默认值/模板、`api.ts` Tauri 桥接与浏览器 mock、`App.tsx` 主界面、`App.css` 样式）
- `src/DownloadView.tsx` — 模型下载界面（仓库、文件列表、本机评估、任务进度）
- `src/assess.ts` — 运行可行性估算（参数/量化解析、内存估算、结论与建议、速度粗估）
- `src-tauri/src/lib.rs` — Rust 后端：参数拼装、二进制检测、模型扫描、进程管理、日志转发、健康检查、状态读写、仓库与模型搜索、流式下载（暂停 / 继续 / 取消、Range 断点续传）
- `src-tauri/icons-src/` — 图标源文件

## 默认配置说明

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| 监听地址 / 端口 | `127.0.0.1:8080` | OpenAI 兼容接口位于 `/v1` |
| 上下文 `-c` | 32768 | 按需调整，24GB 机器不建议一上来开满 |
| GPU 层数 `-ngl` | 99 | 99 表示全部放到 Metal |
| Flash Attention `-fa` | on | 省内存、通常也更快 |
| KV cache `-ctk/-ctv` | q8_0 | 比 f16 省一半 KV 内存 |
| `--jinja` | 开 | 使用模型内置聊天模板 / 工具调用 |
| 推理强度 | 模型默认 | 可设为 low/medium/high/xhigh |

## 测试

```bash
cd src-tauri && cargo test            # 参数拼装、引号转义、路径分类、主机映射、URL 编码等单测
cd src-tauri && cargo test -- --include-ignored   # 额外跑两个真实联网测试（hf-mirror 文件列表 + resolve 下载）
pnpm build                            # 前端 tsc + vite 构建
```


## 安装与首次打开

- **macOS**：dmg 未做 Apple Developer ID 签名与公证，首次打开可能提示「Apple 无法验证 LlamaDesk」。把 App 拖进「应用程序」后执行 `xattr -dr com.apple.quarantine /Applications/LlamaDesk.app`，或在「系统设置 → 隐私与安全性」点「仍要打开」，或右键 App →「打开」。
- **Windows**：未签名安装包可能触发 SmartScreen，点「更多信息 → 仍要运行」。
- **Linux**：AppImage 需 `chmod +x`，或用 `.deb` / `.rpm` 安装。

## 发布

推送 `v*` 标签或手动触发 `.github/workflows/release.yml`，GitHub Actions 会分别构建 macOS Apple Silicon（aarch64）与 Intel（x64）、Windows、Linux 安装包并创建草稿 Release，确认后发布即可。
