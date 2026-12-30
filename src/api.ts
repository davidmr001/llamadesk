import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { open as tauriOpen } from "@tauri-apps/plugin-dialog";
import { openUrl as tauriOpenUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ModelFile, ServerConfig } from "./types";

const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface OpenDialogOptions {
  multiple?: boolean;
  directory?: boolean;
  title?: string;
  filters?: { name: string; extensions: string[] }[];
}

type EventHandler = (event: { payload: never }) => void;

const mockHandlers = new Map<string, Set<EventHandler>>();
const mockLogs: { id: number; stream: string; text: string }[] = [];
let mockLogId = 1;
let mockPid: number | null = null;
let mockReady = false;
let mockCancel = false;
let mockPaused = false;
let mockTimers: number[] = [];

const MOCK_DIR = "/Users/david/models";
const mockModels: ModelFile[] = [
  {
    path: `${MOCK_DIR}/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf`,
    name: "Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
    size: 15686273440,
    kind: "model",
  },
  {
    path: `${MOCK_DIR}/Qwen3-8B-4bit.gguf`,
    name: "Qwen3-8B-4bit.gguf",
    size: 5100000000,
    kind: "model",
  },
  {
    path: `${MOCK_DIR}/mmproj-Muse-Glimmer-1.5-30B-INT4.gguf`,
    name: "mmproj-Muse-Glimmer-1.5-30B-INT4.gguf",
    size: 1660000000,
    kind: "mmproj",
  },
  {
    path: `${MOCK_DIR}/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf`,
    name: "dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
    size: 1880000000,
    kind: "draft",
  },
];

function emitMock(event: string, payload: unknown) {
  const set = mockHandlers.get(event);
  if (!set) return;
  set.forEach((h) => h({ payload } as { payload: never }));
}

function mockPushLog(stream: string, text: string) {
  const line = { id: mockLogId++, stream, text };
  mockLogs.push(line);
  emitMock("server-log", line);
}

function mockQuote(s: string): string {
  if (s && /^[A-Za-z0-9\-_./=:@%+,]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function mockArgs(c: ServerConfig): string[] {
  const a: string[] = ["-m", c.model];
  if (c.modelAlias.trim()) a.push("--alias", c.modelAlias.trim());
  if (c.mmproj) a.push("--mmproj", c.mmproj);
  if (c.specType !== "none" && c.draftModel) {
    a.push("-md", c.draftModel, "--spec-type", c.specType);
    if (c.specDraftNMax > 0) a.push("--spec-draft-n-max", String(c.specDraftNMax));
  }
  a.push("-c", String(c.ctxSize), "-ngl", String(c.nGpuLayers), "-fa", c.flashAttn);
  a.push("-ctk", c.cacheTypeK, "-ctv", c.cacheTypeV);
  a.push("--host", c.host, "--port", String(c.port));
  if (c.apiKey.trim()) a.push("--api-key", c.apiKey.trim());
  if (c.parallel > 0) a.push("-np", String(c.parallel));
  if (c.jinja) a.push("--jinja");
  if (c.reasoningEffort && c.reasoningEffort !== "default") {
    a.push("--reasoning-effort", c.reasoningEffort);
  }
  if (c.temperature !== null) a.push("--temp", String(c.temperature));
  if (c.topP !== null) a.push("--top-p", String(c.topP));
  if (c.topK !== null) a.push("--top-k", String(c.topK));
  if (c.extraArgs.trim()) a.push(...c.extraArgs.trim().split(/\s+/));
  return a;
}

function mockCommand(c: ServerConfig): string {
  return [c.binary, ...mockArgs(c)].map(mockQuote).join(" ");
}

async function mockInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  switch (cmd) {
    case "load_state": {
      const raw = localStorage.getItem("llamadesk-preview-state");
      return (raw ? JSON.parse(raw) : { config: null, presets: [], modelDir: "~/models", theme: "system" }) as T;
    }
    case "save_state": {
      localStorage.setItem("llamadesk-preview-state", JSON.stringify(args?.state));
      return undefined as T;
    }
    case "system_info":
      return {
        chip: "Apple M2",
        memoryGb: 24,
        cpuCores: 8,
        arch: "aarch64",
        osVersion: "macOS 26.2",
        hostname: "mac-mini",
      } as T;
    case "disk_info":
      return { availableBytes: 190 * 1024 ** 3, totalBytes: 954 * 1024 ** 3 } as T;
    case "detect_llama_server":
      return [
        {
          path: "/opt/homebrew/bin/llama-server",
          version: "version: 8620 (preview)",
          source: "Homebrew",
        },
      ] as T;
    case "validate_binary":
      return "version: 8620 (preview)" as T;
    case "scan_models":
      return mockModels as T;
    case "model_siblings": {
      const modelPath = String(args?.modelPath ?? "");
      const dir = modelPath.slice(0, modelPath.lastIndexOf("/"));
      return mockModels.filter((m) => m.path.startsWith(dir + "/")) as T;
    }
    case "preview_command": {
      const config = args?.config as ServerConfig;
      return { program: config.binary, args: mockArgs(config), command: mockCommand(config) } as T;
    }
    case "start_server": {
      const config = args?.config as ServerConfig;
      mockLogs.length = 0;
      emitMock("server-log-cleared", null);
      mockPid = 4821;
      mockReady = false;
      if (config.model.includes("/bad")) {
        const errScript: [number, string, string][] = [
          [80, "stderr", "ggml_metal_init: picking default device: Apple M2"],
          [200, "stderr", "mtmd_get_memory_usage: error: load_hparams: unknown projector type: muse-glimmer-1.5"],
          [360, "stderr", "srv load_model: failed to load multimodal model, mmproj-Muse-Glimmer-1.5-30B-INT4.gguf"],
          [480, "stderr", "srv server_run: exiting due to model loading error"],
        ];
        mockTimers = errScript.map(([ms, stream, text]) => window.setTimeout(() => mockPushLog(stream, text), ms));
        mockTimers.push(
          window.setTimeout(() => {
            mockPid = null;
            mockReady = false;
            emitMock("server-exit", { code: 1, reason: "exited" });
          }, 700),
        );
        return {
          pid: mockPid,
          url: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`,
          command: mockCommand(config),
        } as T;
      }
      const script: [number, string, string][] = [
        [80, "stderr", "ggml_metal_init: picking default device: Apple M2"],
        [220, "stderr", "load_tensors: offloaded 49/49 layers to GPU"],
        [360, "stderr", `llama_context: n_ctx = ${config.ctxSize}, n_batch = 2048`],
        [520, "stderr", `main: speculative decoding: type = ${config.specType}, draft = ${config.draftModel ? "dflash" : "none"}`],
        [700, "stderr", `main: server is listening on http://${config.host}:${config.port}`],
        [950, "stdout", `[preview] prompt 512 tokens, eval 231.4 tok/s | gen 6.8 tok/s`],
      ];
      mockTimers = script.map(([ms, stream, text]) =>
        window.setTimeout(() => mockPushLog(stream, text), ms),
      );
      mockTimers.push(
        window.setTimeout(() => {
          mockReady = true;
        }, 1200),
      );
      return {
        pid: mockPid,
        url: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`,
        command: mockCommand(config),
      } as T;
    }
    case "stop_server": {
      mockTimers.forEach((t) => window.clearTimeout(t));
      mockTimers = [];
      mockPid = null;
      mockReady = false;
      emitMock("server-exit", { code: null, reason: "stopped" });
      return undefined as T;
    }
    case "server_status":
      return { running: mockPid !== null, pid: mockPid } as T;
    case "get_logs":
      return [...mockLogs] as T;
    case "check_health":
      return { ok: mockPid !== null && mockReady, detail: mockReady ? "模型已就绪" : "模型加载中" } as T;
    case "search_repo_models": {
      const q = String(args?.query ?? "").toLowerCase();
      const catalog = [
        { id: "meta-models/Muse-Glimmer-1.5-30B-GGUF", downloads: 2316663, likes: 640, pipelineTag: "image-text-to-text" },
        { id: "unsloth/Muse-Glimmer-1.5-30B-GGUF", downloads: 4301820, likes: 1214, pipelineTag: "image-text-to-text" },
        { id: "lmstudio-community/Muse-Glimmer-1.5-30B-MLX-4bit", downloads: 512000, likes: 233, pipelineTag: "text-generation" },
        { id: "unsloth/Qwen4-35B-A3B-GGUF", downloads: 24000000, likes: 3120, pipelineTag: "text-generation" },
        { id: "ggml-org/Muse-Glimmer-1.5-30B-GGUF", downloads: 330000, likes: 180, pipelineTag: "image-text-to-text" },
        { id: "unsloth/Qwen3-8B-GGUF", downloads: 9900000, likes: 860, pipelineTag: "text-generation" },
      ];
      return (q ? catalog.filter((c) => c.id.toLowerCase().includes(q)) : catalog) as T;
    }
    case "list_repo_files":
      return [
        { path: ".gitattributes", size: 1497 },
        { path: "LICENSE", size: 11358 },
        { path: "README.md", size: 17532 },
        { path: "Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf", size: 15686273440 },
        { path: "mmproj-Muse-Glimmer-1.5-30B-INT4.gguf", size: 1660000000 },
        { path: "dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf", size: 1880000000 },
        { path: "USAGE_POLICY.md", size: 5238 },
      ] as T;
    case "start_download": {
      const request = args?.request as {
        files: { path: string; size: number }[];
        targetDir: string;
      };
      const files = request.files;
      const overallTotal = files.reduce((sum, f) => sum + f.size, 0);
      mockCancel = false;
      mockPaused = false;
      let overallDone = 0;
      const step = (idx: number) => {
        if (idx >= files.length) {
          emitMock("download-finished", overallDone);
          return;
        }
        const f = files[idx];
        const chunks = 12;
        let i = 0;
        const tick = () => {
          if (mockPaused) {
            emitMock("download-progress", {
              file: f.path,
              index: idx + 1,
              totalFiles: files.length,
              downloaded: f.size * (i / chunks),
              total: f.size,
              overallDownloaded: overallDone + f.size * (i / chunks),
              overallTotal,
              status: "paused",
              message: "已暂停，继续时从已下载部分续传",
            });
            mockTimers.push(window.setTimeout(tick, 200));
            return;
          }
          if (mockCancel) {
            emitMock("download-progress", {
              file: f.path,
              index: idx + 1,
              totalFiles: files.length,
              downloaded: f.size * (i / chunks),
              total: f.size,
              overallDownloaded: overallDone + f.size * (i / chunks),
              overallTotal,
              status: "cancelled",
              message: "已取消，已删除未完成的临时文件",
            });
            return;
          }
          i += 1;
          const done = i >= chunks;
          emitMock("download-progress", {
            file: f.path,
            index: idx + 1,
            totalFiles: files.length,
            downloaded: f.size * (i / chunks),
            total: f.size,
            overallDownloaded: overallDone + f.size * (i / chunks),
            overallTotal,
            status: done ? "done" : "downloading",
            message: done ? "下载完成" : "",
          });
          if (done) {
            overallDone += f.size;
            mockTimers.push(window.setTimeout(() => step(idx + 1), 120));
          } else {
            mockTimers.push(window.setTimeout(tick, 110));
          }
        };
        tick();
      };
      mockTimers.push(window.setTimeout(() => step(0), 60));
      return request.targetDir.replace(/^~/, "/Users/david") as T;
    }
    case "cancel_download":
      mockCancel = true;
      return undefined as T;
    case "pause_download":
      mockPaused = true;
      return undefined as T;
    case "resume_download":
      mockPaused = false;
      return undefined as T;
    case "delete_download_files":
      return (((args?.files as string[] | undefined) ?? []) as unknown) as T;
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!hasTauri) return mockInvoke<T>(cmd, args);
  return tauriInvoke<T>(cmd, args);
}

export async function listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void> {
  if (!hasTauri) {
    const wrapped = handler as unknown as EventHandler;
    const set = mockHandlers.get(event) ?? new Set<EventHandler>();
    set.add(wrapped);
    mockHandlers.set(event, set);
    return () => set.delete(wrapped);
  }
  return tauriListen<T>(event, handler);
}

export async function pickFile(opts: OpenDialogOptions): Promise<string | null> {
  if (!hasTauri) {
    if (opts.directory) return MOCK_DIR;
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".gguf";
      input.style.display = "none";
      input.onchange = () => {
        const file = input.files?.[0];
        input.remove();
        resolve(file ? `${MOCK_DIR}/${file.name}` : null);
      };
      document.body.appendChild(input);
      input.click();
      window.setTimeout(() => {
        if (document.body.contains(input)) {
          input.remove();
          resolve(null);
        }
      }, 60000);
    });
  }
  const picked = await tauriOpen({
    multiple: false,
    directory: opts.directory ?? false,
    title: opts.title,
    filters: opts.filters,
  });
  return typeof picked === "string" ? picked : null;
}

export async function openExternal(url: string): Promise<void> {
  if (!hasTauri) {
    window.open(url, "_blank");
    return;
  }
  await tauriOpenUrl(url);
}

export function onFileDrop(cb: (paths: string[]) => void): () => void {
  if (!hasTauri) return () => {};
  let unlisten: (() => void) | null = null;
  let disposed = false;
  getCurrentWebview()
    .onDragDropEvent((event) => {
      if (event.payload.type === "drop") {
        cb(event.payload.paths ?? []);
      }
    })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function startWindowDrag(): void {
  if (!hasTauri) return;
  void getCurrentWindow().startDragging().catch(() => {});
}

export function toggleWindowZoom(): void {
  if (!hasTauri) return;
  void getCurrentWindow().toggleMaximize().catch(() => {});
}

export function onCloseRequested(handler: () => void): () => void {
  if (!hasTauri) {
    (window as unknown as { __ldSimulateClose?: () => void }).__ldSimulateClose = handler;
    return () => {
      delete (window as unknown as { __ldSimulateClose?: () => void }).__ldSimulateClose;
    };
  }
  let unlisten: (() => void) | null = null;
  let disposed = false;
  getCurrentWindow()
    .onCloseRequested((event) => {
      event.preventDefault();
      handler();
    })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function quitApp(): void {
  if (!hasTauri) {
    const w = window as unknown as { __ldQuitCalled?: number };
    w.__ldQuitCalled = (w.__ldQuitCalled ?? 0) + 1;
    return;
  }
  void tauriInvoke("quit_app").catch(() => {});
}
