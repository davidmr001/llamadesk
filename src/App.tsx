import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { invoke, listen, onCloseRequested, onFileDrop, openExternal, pickFile, quitApp, startWindowDrag, toggleWindowZoom } from "./api";
import DownloadView from "./DownloadView";
import { recommendForModel } from "./recommend";
import { AutoThemeIcon, CheckCircleIcon, CopyIcon, MoonIcon, PickButton, RefreshIcon, SunIcon } from "./Icons";
import type {
  AppStateFile,
  AppView,
  ThemeMode,
  BinaryCandidate,
  CommandPreview,
  ExitPayload,
  Health,
  LogLine,
  ModelFile,
  Phase,
  Preset,
  ServerConfig,
  ServerStatus,
  Started,
  SystemInfo,
  Tab,
} from "./types";
import { baseName, clampInt, copyText, defaultConfig, formatBytes, normalizeConfig, templates } from "./lib";

type Toast = { kind: "ok" | "err" | "info"; text: string } | null;

function Field({
  label,
  hint,
  tip,
  children,
  wide,
}: {
  label: string;
  hint?: string;
  tip?: string;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`field${wide ? " field-wide" : ""}`}>
      <span className="field-label">
        <span className="label-text">
          {label}
          {tip && (
            <span className="tip" tabIndex={0} data-tip={tip}>
              ?
            </span>
          )}
        </span>
        {hint && <span className="field-hint">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

function OptionalNumber({
  value,
  onChange,
  placeholder,
  step,
  min,
  max,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder: string;
  step?: number;
  min?: number;
  max?: number;
}) {
  return (
    <input
      className="input"
      type="number"
      value={value === null ? "" : value}
      placeholder={placeholder}
      step={step}
      min={min}
      max={max}
      onChange={(e) => {
        const raw = e.target.value;
        if (raw.trim() === "") {
          onChange(null);
          return;
        }
        const n = Number(raw);
        onChange(Number.isFinite(n) ? n : null);
      }}
    />
  );
}

const PHASE_META: Record<Phase, { label: string; tone: string }> = {
  stopped: { label: "已停止", tone: "idle" },
  starting: { label: "正在启动…", tone: "busy" },
  loading: { label: "加载模型中…", tone: "busy" },
  ready: { label: "运行中", tone: "good" },
  error: { label: "进程已退出", tone: "bad" },
};

export default function App() {
  const [config, setConfig] = useState<ServerConfig>(defaultConfig());
  const [presets, setPresets] = useState<Preset[]>([]);
  const [modelDir, setModelDir] = useState("~/models");
  const [view, setView] = useState<AppView>("server");
  const [repoEndpoint, setRepoEndpoint] = useState("https://hf-mirror.com");
  const [downloadDir, setDownloadDir] = useState("~/models");
  const [theme, setTheme] = useState<ThemeMode>("system");
  const [loaded, setLoaded] = useState(false);

  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [binaries, setBinaries] = useState<BinaryCandidate[]>([]);
  const [binaryVersion, setBinaryVersion] = useState("");
  const [detecting, setDetecting] = useState(true);
  const [siblings, setSiblings] = useState<ModelFile[]>([]);
  const [scanResults, setScanResults] = useState<ModelFile[] | null>(null);
  const [scanning, setScanning] = useState(false);

  const [phase, setPhase] = useState<Phase>("stopped");
  const [pid, setPid] = useState<number | null>(null);
  const [serverUrl, setServerUrl] = useState("");
  const [healthDetail, setHealthDetail] = useState("");
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [autoScroll, setAutoScroll] = useState(true);
  const [tab, setTab] = useState<Tab>("logs");
  const [preview, setPreview] = useState("");
  const [toast, setToast] = useState<Toast>(null);

  const [presetName, setPresetName] = useState("");
  const [selectedPreset, setSelectedPreset] = useState("");
  const [hintDismissed, setHintDismissed] = useState(false);
  const [shutdown, setShutdown] = useState<{ phase: "stopping" | "countdown"; remaining: number } | null>(null);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const shutdownRef = useRef<{ phase: "stopping" | "countdown"; remaining: number } | null>(null);
  const shutdownHandlerRef = useRef<() => void>(() => {});
  const stateSnapshotRef = useRef<AppStateFile | null>(null);
  const siblingsFetchedFor = useRef<string>("");
  shutdownRef.current = shutdown;

  const showToast = useCallback((kind: "ok" | "err" | "info", text: string) => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(t);
  }, [toast]);

  const applyModel = useCallback(async (path: string) => {
    setConfig((c) => ({ ...c, model: path, mmproj: "", draftModel: "", specType: "none" }));
    try {
      const sib = await invoke<ModelFile[]>("model_siblings", { modelPath: path });
      setSiblings(sib);
      const mm = sib.find((s) => s.kind === "mmproj");
      const dr = sib.find((s) => s.kind === "draft");
      setConfig((c) => {
        if (c.model !== path) return c;
        return {
          ...c,
          mmproj: mm ? mm.path : "",
          draftModel: dr ? dr.path : "",
          specType: dr ? "draft-dflash2" : "none",
        };
      });
    } catch {
      setSiblings([]);
    }
  }, []);

  const detectBinaries = useCallback(async (prefer?: string) => {
    setDetecting(true);
    try {
      const list = await invoke<BinaryCandidate[]>("detect_llama_server");
      setBinaries(list);
      setConfig((c) => {
        if (prefer && prefer.trim()) return { ...c, binary: prefer };
        if (c.binary && list.some((b) => b.path === c.binary)) return c;
        if (list.length > 0) return { ...c, binary: list[0].path };
        return c;
      });
    } catch (e) {
      showToast("err", `检测 llama-server 失败：${String(e)}`);
    } finally {
      setDetecting(false);
    }
  }, [showToast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [state, sys] = await Promise.all([
          invoke<AppStateFile>("load_state"),
          invoke<SystemInfo>("system_info"),
        ]);
        if (cancelled) return;
        setSystem(sys);
        setPresets(state.presets ?? []);
        if (state.modelDir) setModelDir(state.modelDir);
        if (state.repoEndpoint) setRepoEndpoint(state.repoEndpoint);
        if (state.downloadDir) setDownloadDir(state.downloadDir);
        if (state.theme === "light" || state.theme === "dark" || state.theme === "system") {
          setTheme(state.theme);
        }
        const cfg = normalizeConfig(state.config);
        setConfig(cfg);
        setLoaded(true);
        if (cfg.model) {
          showToast("info", "已载入上次保存的配置");
        }
        await detectBinaries(cfg.binary);
        if (cfg.binary) {
          try {
            const v = await invoke<string>("validate_binary", { path: cfg.binary });
            if (!cancelled) setBinaryVersion(v);
          } catch {
            /* binary may have moved; detection will refill */
          }
        }
        if (cfg.model) {
          try {
            const sib = await invoke<ModelFile[]>("model_siblings", { modelPath: cfg.model });
            if (!cancelled) setSiblings(sib);
          } catch {
            /* ignore */
          }
        }
        const status = await invoke<ServerStatus>("server_status");
        if (!cancelled && status.running) {
          setPid(status.pid);
          setPhase("loading");
          setServerUrl(`http://${cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host}:${cfg.port}`);
          const existing = await invoke<LogLine[]>("get_logs");
          if (!cancelled) setLogs(existing);
        }
      } catch (e) {
        if (!cancelled) {
          setLoaded(true);
          showToast("err", `初始化失败：${String(e)}`);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const unLog = listen<LogLine>("server-log", (e) => {
      setLogs((prev) => {
        const next = [...prev, e.payload];
        return next.length > 4000 ? next.slice(next.length - 4000) : next;
      });
    });
    const unCleared = listen("server-log-cleared", () => setLogs([]));
    const unExit = listen<ExitPayload>("server-exit", (e) => {
      setPid(null);
      setHealthDetail("");
      setShutdown((s) => (s && s.phase === "stopping" ? { phase: "countdown", remaining: 30 } : s));
      if (e.payload.reason === "stopped") {
        setPhase("stopped");
        if (!shutdownRef.current || shutdownRef.current.phase !== "stopping") {
          showToast("info", "服务器已停止");
        }
      } else {
        setPhase("error");
        showToast(
          "err",
          e.payload.code === null
            ? "llama-server 意外退出，请查看日志"
            : `llama-server 退出，退出码 ${e.payload.code}`,
        );
      }
    });
    return () => {
      unLog.then((f) => f());
      unCleared.then((f) => f());
      unExit.then((f) => f());
    };
  }, [showToast]);

  useEffect(() => {
    if (phase !== "starting" && phase !== "loading" && phase !== "ready") return;
    let alive = true;
    const tick = async () => {
      try {
        const h = await invoke<Health>("check_health", { host: config.host, port: config.port });
        if (!alive) return;
        setHealthDetail(h.detail);
        setPhase((p) => {
          if (!h.ok) return p === "ready" ? "loading" : p;
          return "ready";
        });
        const st = await invoke<ServerStatus>("server_status");
        if (!alive) return;
        if (!st.running) {
          setPid(null);
          setPhase((p) => (p === "ready" || p === "loading" ? p : "stopped"));
        }
      } catch {
        /* keep current phase; exit event will settle it */
      }
    };
    tick();
    const t = window.setInterval(tick, 1500);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [phase, config.host, config.port]);

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(async () => {
      try {
        const p = await invoke<CommandPreview>("preview_command", { config });
        if (alive) setPreview(p.command);
      } catch {
        /* ignore preview failures */
      }
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [config]);

  useEffect(() => {
    if (!loaded) return;
    const t = window.setTimeout(() => {
      invoke("save_state", {
        state: { config, presets, modelDir, repoEndpoint, downloadDir, theme } satisfies AppStateFile,
      }).catch(() => {});
    }, 400);
    return () => window.clearTimeout(t);
  }, [config, presets, modelDir, repoEndpoint, downloadDir, theme, loaded]);

  stateSnapshotRef.current = { config, presets, modelDir, repoEndpoint, downloadDir, theme };

  const flushState = useCallback(() => {
    const snapshot = stateSnapshotRef.current;
    if (!snapshot) return;
    invoke("save_state", { state: snapshot }).catch(() => {});
  }, []);

  useEffect(() => {
    const unClose = onCloseRequested(() => shutdownHandlerRef.current());
    const unWin = listen("app-close-requested", () => shutdownHandlerRef.current());
    return () => {
      unClose();
      unWin.then((f) => f()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!shutdown || shutdown.phase !== "countdown") return;
    if (shutdown.remaining <= 0) {
      flushState();
      quitApp();
      return;
    }
    const t = window.setTimeout(() => {
      setShutdown((s) => (s && s.phase === "countdown" ? { ...s, remaining: s.remaining - 1 } : s));
    }, 1000);
    return () => window.clearTimeout(t);
  }, [shutdown, flushState]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const resolved = theme === "system" ? (mq.matches ? "light" : "dark") : theme;
      document.documentElement.dataset.theme = resolved;
    };
    apply();
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    if (!config.model) return;
    if (siblings.some((s) => s.path === config.model)) return;
    if (siblingsFetchedFor.current === config.model) return;
    siblingsFetchedFor.current = config.model;
    let alive = true;
    invoke<ModelFile[]>("model_siblings", { modelPath: config.model })
      .then((list) => {
        if (alive) setSiblings(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [config.model, siblings]);

  useEffect(() => {
    if (!config.binary) {
      setBinaryVersion("");
      return;
    }
    let alive = true;
    invoke<string>("validate_binary", { path: config.binary })
      .then((v) => {
        if (alive) setBinaryVersion(v);
      })
      .catch(() => {
        if (alive) setBinaryVersion("");
      });
    return () => {
      alive = false;
    };
  }, [config.binary]);

  useEffect(() => {
    return onFileDrop((paths) => {
      for (const path of paths) {
        const lower = path.toLowerCase();
        if (!lower.endsWith(".gguf")) continue;
        const name = baseName(path).toLowerCase();
        if (name.includes("mmproj")) {
          setConfig((c) => ({ ...c, mmproj: path }));
        } else if (name.includes("dflash") || name.includes("draft")) {
          setConfig((c) => ({
            ...c,
            draftModel: path,
            specType: c.specType === "none" ? "draft-dflash2" : c.specType,
          }));
        } else {
          void applyModel(path);
        }
      }
    });
  }, [applyModel]);

  useEffect(() => {
    if (!autoScroll) return;
    logEndRef.current?.scrollIntoView({ block: "end" });
  }, [logs, autoScroll, tab]);

  const patch = useCallback(<K extends keyof ServerConfig>(key: K, value: ServerConfig[K]) => {
    setConfig((c) => ({ ...c, [key]: value }));
  }, []);

  const pickBinary = async () => {
    const picked = await pickFile({ directory: false, title: "选择 llama-server 可执行文件" });
    if (picked) {
      try {
        const v = await invoke<string>("validate_binary", { path: picked });
        patch("binary", picked);
        setBinaryVersion(v);
        showToast("ok", "已设置 llama-server");
      } catch (e) {
        showToast("err", String(e));
      }
    }
  };

  const pickGguf = async (kind: "model" | "mmproj" | "draft") => {
    const picked = await pickFile({
      directory: false,
      title: kind === "model" ? "选择主模型 (.gguf)" : kind === "mmproj" ? "选择视觉投影 mmproj (.gguf)" : "选择草稿模型 (.gguf)",
      filters: [{ name: "GGUF 模型", extensions: ["gguf"] }],
    });
    if (!picked) return;
    if (kind === "model") {
      await applyModel(picked);
    } else if (kind === "mmproj") {
      patch("mmproj", picked);
    } else {
      setConfig((c) => ({
        ...c,
        draftModel: picked,
        specType: c.specType === "none" ? "draft-dflash2" : c.specType,
      }));
    }
  };

  const scanDir = async () => {
    setScanning(true);
    try {
      const res = await invoke<ModelFile[]>("scan_models", { dir: modelDir });
      setScanResults(res);
      if (res.length === 0) showToast("info", "该目录下没有找到 .gguf 文件");
    } catch (e) {
      setScanResults([]);
      showToast("err", String(e));
    } finally {
      setScanning(false);
    }
  };

  const startServer = async () => {
    setLogs([]);
    setHealthDetail("");
    setHintDismissed(false);
    setTab("logs");
    setPhase("starting");
    try {
      const res = await invoke<Started>("start_server", { config });
      setPid(res.pid);
      setServerUrl(res.url);
      setPhase("loading");
    } catch (e) {
      setPhase("stopped");
      showToast("err", String(e));
    }
  };

  const stopServer = async () => {
    try {
      await invoke("stop_server");
    } catch (e) {
      showToast("err", String(e));
    }
  };

  const doCopy = async (text: string, label: string) => {
    const ok = await copyText(text);
    showToast(ok ? "ok" : "err", ok ? `${label}已复制` : "复制失败");
  };

  const serverOrigin = useMemo(() => {
    if (serverUrl) return serverUrl;
    const host = config.host === "0.0.0.0" || !config.host ? "127.0.0.1" : config.host;
    return `http://${host}:${config.port}`;
  }, [serverUrl, config.host, config.port]);

  const running = phase === "starting" || phase === "loading" || phase === "ready";
  const meta = PHASE_META[phase];
  const busy = phase === "starting" || phase === "loading";
  const installed = binaries.length > 0 || Boolean(binaryVersion);

  shutdownHandlerRef.current = () => {
    if (shutdownRef.current) return;
    flushState();
    if (!running) {
      quitApp();
      return;
    }
    setShutdown({ phase: "stopping", remaining: 30 });
    invoke("stop_server").catch(() => {});
  };

  const cancelShutdown = () => setShutdown(null);
  const modelSuggestions = siblings.filter((s) => s.kind === "mmproj");
  const draftSuggestions = siblings.filter((s) => s.kind === "draft");

  const applyTemplate = (id: string) => {
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) return;
    setConfig((c) => tpl.apply(c));
    showToast("info", `已应用模板：${tpl.label}`);
  };

  const savePreset = () => {
    const name = presetName.trim();
    if (!name) {
      showToast("err", "请先输入预设名称");
      return;
    }
    setPresets((prev) => {
      const exists = prev.some((p) => p.name === name);
      const next = exists
        ? prev.map((p) => (p.name === name ? { name, config } : p))
        : [...prev, { name, config }];
      return next;
    });
    setSelectedPreset(name);
    setPresetName("");
    showToast("ok", `预设「${name}」已保存`);
  };

  const applyPreset = (name: string) => {
    setSelectedPreset(name);
    const p = presets.find((x) => x.name === name);
    if (!p) return;
    setConfig(normalizeConfig(p.config));
    showToast("info", `已载入预设「${name}」`);
  };

  const deletePreset = () => {
    if (!selectedPreset) return;
    const name = selectedPreset;
    setPresets((prev) => prev.filter((p) => p.name !== name));
    setSelectedPreset("");
    showToast("info", `已删除预设「${name}」`);
  };

  const recommendation = useMemo(
    () =>
      recommendForModel(
        { model: config.model, mmproj: config.mmproj, draftModel: config.draftModel },
        siblings,
        system,
      ),
    [config.model, config.mmproj, config.draftModel, siblings, system],
  );

  const applyRecommendation = () => {
    if (!recommendation) return;
    setConfig((c) => ({ ...c, ...recommendation.config }));
    showToast("ok", "已应用推荐配置");
  };

  const saveRecommendation = () => {
    if (!recommendation) return;
    const applied = { ...config, ...recommendation.config };
    const name = recommendation.label;
    setPresets((prev) => {
      const exists = prev.some((p) => p.name === name);
      return exists ? prev.map((p) => (p.name === name ? { name, config: applied } : p)) : [...prev, { name, config: applied }];
    });
    setSelectedPreset(name);
    showToast("ok", `已保存预设「${name}」`);
  };

  const useDownloadedFile = useCallback(
    (path: string) => {
      const name = baseName(path).toLowerCase();
      if (name.includes("mmproj")) {
        patch("mmproj", path);
      } else if (name.includes("dflash") || name.includes("draft")) {
        setConfig((c) => ({
          ...c,
          draftModel: path,
          specType: c.specType === "none" ? "draft-dflash2" : c.specType,
        }));
      } else {
        void applyModel(path);
      }
      setView("server");
      showToast("ok", `已填入配置：${baseName(path)}`);
    },
    [applyModel, patch, showToast],
  );

  const logHint = useMemo(() => {
    if (logs.length === 0) return null;
    const text = logs.map((l) => l.text).join("\n").toLowerCase();
    if (text.includes("unknown projector type") || text.includes("unknown model architecture")) {
      return {
        title: "llama-server 版本过旧，不认识这个模型 / 视觉投影",
        body: "Muse Glimmer 1.5 的视觉投影需要 llama.cpp b13489 及以后版本（PR #35153）。升级 Homebrew 版：brew upgrade llama.cpp；或者从源码编译最新版，再用左侧的文件夹按钮重新选择 llama-server 二进制。临时验证可以先清空「视觉投影 mmproj」只跑文本。",
        cmd: "brew upgrade llama.cpp",
      };
    }
    if (text.includes("address already in use") || text.includes("failed to bind")) {
      return {
        title: "端口被占用",
        body: "换一个端口，或先停掉占用该端口的进程。",
        cmd: "",
      };
    }
    if (text.includes("out of memory") || text.includes("failed to allocate") || text.includes("unable to allocate")) {
      return {
        title: "内存不足",
        body: "降低上下文长度、取消勾选 mmproj / 草稿模型，或换更小的量化版本。",
        cmd: "",
      };
    }
    if (text.includes("failed to load model") || text.includes("model loading error")) {
      return {
        title: "模型加载失败",
        body: "看日志里的第一处 error。常见原因：llama.cpp 版本过旧（不认识该模型或 mmproj）、内存不足、模型文件不完整。",
        cmd: "brew upgrade llama.cpp",
      };
    }
    return null;
  }, [logs]);

  const logText = useMemo(() => logs.map((l) => l.text).join("\n"), [logs]);

  return (
    <div className="app">
      <header
        className="topbar"
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const target = e.target as HTMLElement;
          if (target.closest("button, input, select, textarea, a, .nav")) return;
          startWindowDrag();
        }}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest("button, input, select, textarea, a, .nav")) return;
          toggleWindowZoom();
        }}
      >
        <div className="brand" data-tauri-drag-region>
          <span className="brand-mark">L</span>
          <div className="brand-text">
            <strong>LlamaDesk</strong>
            <span>llama.cpp 桌面控制台</span>
          </div>
          <span className="version-chip" title={`LlamaDesk ${__APP_VERSION__}`}>
            v{__APP_VERSION__}
          </span>
        </div>

        <span
          className={`top-status tone-${meta.tone}`}
          title={`推理服务：${meta.label}`}
          aria-label={`推理服务：${meta.label}`}
        >
          <i />
        </span>

        <nav className="nav">
          <button className={view === "server" ? "active" : ""} onClick={() => setView("server")}>
            启动服务
          </button>
          <button className={view === "download" ? "active" : ""} onClick={() => setView("download")}>
            下载模型
          </button>
        </nav>

        <div className="topbar-info" data-tauri-drag-region>
          {system && (
            <span className="chip" title={system.osVersion}>
              {system.chip || "Mac"} · {system.memoryGb} GB
            </span>
          )}
        </div>

        <div className="topbar-actions">
          <div className="theme-pill" role="group" aria-label="界面配色主题" title="界面配色主题">
            <span
              className="theme-thumb"
              style={{ transform: `translateX(${["system", "light", "dark"].indexOf(theme) * 28}px)` }}
            />
            {(
              [
                { id: "system", label: "跟随系统", Icon: AutoThemeIcon },
                { id: "light", label: "浅色主题", Icon: SunIcon },
                { id: "dark", label: "深色主题", Icon: MoonIcon },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className={theme === id ? "active" : ""}
                title={label}
                aria-label={label}
                aria-pressed={theme === id}
                onClick={() => setTheme(id as ThemeMode)}
              >
                <Icon />
              </button>
            ))}
          </div>
          {installed ? (
            <button
              type="button"
              className={`install-chip${detecting ? " busy" : ""}`}
              disabled={detecting}
              title={`llama.cpp 已安装：${config.binary || binaries[0]?.path || ""}${
                binaryVersion ? `\n${binaryVersion}` : ""
              }\n点击重新检测`}
              onClick={() => detectBinaries()}
            >
              <CheckCircleIcon />
              <span>已安装</span>
              <RefreshIcon spinning={detecting} />
            </button>
          ) : (
            <button
              type="button"
              className="btn ghost"
              disabled={detecting}
              title="扫描 PATH、Homebrew 与常见源码目录，确认是否安装了 llama-server"
              onClick={() => detectBinaries()}
            >
              {detecting ? "检测中…" : "重新检测"}
            </button>
          )}
        </div>
      </header>

      <div className={`main${view === "download" ? " single" : ""}`}>
        {view === "download" ? (
          <DownloadView
            endpoint={repoEndpoint}
            onEndpointChange={setRepoEndpoint}
            dir={downloadDir}
            onDirChange={setDownloadDir}
            onUseFile={useDownloadedFile}
            onToast={showToast}
            system={system}
            ctxSize={config.ctxSize}
            cacheType={config.cacheTypeK}
            onCtxSizeChange={(v) => patch("ctxSize", v)}
          />
        ) : (
        <>
        <aside className="left">
          <section className="card">
            <div className="card-head">
              <h3>llama-server</h3>
              <span className="card-sub">{binaryVersion || (config.binary ? "版本未知" : "未找到")}</span>
            </div>
            <div className="row">
              <input
                className="input mono"
                value={config.binary}
                placeholder="/opt/homebrew/bin/llama-server"
                onChange={(e) => patch("binary", e.target.value)}
              />
              <PickButton onClick={pickBinary} title="选择 llama-server 可执行文件" />
            </div>
            {binaries.length > 0 && (
              <div className="candidate-list">
                {binaries.slice(0, 3).map((b) => (
                  <button
                    key={b.path}
                    className={`candidate${b.path === config.binary ? " active" : ""}`}
                    title={b.version || b.path}
                    onClick={() => patch("binary", b.path)}
                  >
                    {b.source} · {b.path}
                  </button>
                ))}
              </div>
            )}
            {!config.binary && (
              <p className="hint warn">
                没有检测到 llama-server。可以 <code>brew install llama.cpp</code>，或点「选择…」指定已有二进制。
              </p>
            )}
            <div className="grid-2">
              <Field label="监听地址" tip="llama-server 绑定的网卡地址（--host）。只在本机用保持 127.0.0.1；要让局域网其他设备访问改成 0.0.0.0，注意服务没有鉴权。">
                <input
                  className="input"
                  value={config.host}
                  onChange={(e) => patch("host", e.target.value)}
                  placeholder="127.0.0.1"
                />
              </Field>
              <Field label="端口" tip="HTTP 服务端口（--port），默认 8080。OpenAI 兼容接口在 http://地址:端口/v1，llama.cpp 自带网页在根路径。">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={65535}
                  value={config.port}
                  onChange={(e) => patch("port", clampInt(e.target.value, 8080, 1, 65535))}
                />
              </Field>
            </div>
            <Field
              label="API 密钥（可选）"
              tip="对应 llama-server 的 --api-key。设置后所有请求必须带 Authorization: Bearer <密钥>，第三方客户端（Cherry Studio、Chatbox、Open WebUI、Cline 等）的 API Key 栏填同一个值即可。留空表示不鉴权（此时客户端里随便填任意字符串也能连）。密钥保存在本机配置文件中。"
            >
              <div className="row">
                <input
                  className="input mono"
                  value={config.apiKey}
                  placeholder="留空 = 不鉴权；可点右侧「生成」"
                  onChange={(e) => patch("apiKey", e.target.value)}
                />
                <button
                  className="btn"
                  title="随机生成一个 API 密钥"
                  onClick={() => {
                    const bytes = crypto.getRandomValues(new Uint8Array(18));
                    const key = "sk-llama-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
                    patch("apiKey", key);
                    showToast("ok", "已生成 API 密钥");
                  }}
                >
                  生成
                </button>
                <button
                  className="btn icon-btn"
                  title="复制 API 密钥"
                  aria-label="复制 API 密钥"
                  disabled={!config.apiKey}
                  onClick={() => doCopy(config.apiKey, "API 密钥")}
                >
                  <CopyIcon />
                </button>
              </div>
            </Field>
          </section>

          <section className="card">
            <div className="card-head">
              <h3>模型</h3>
              <span className="card-sub">.gguf</span>
            </div>

            <Field label="主模型" tip="要加载的 GGUF 权重文件（-m），必填。4bit 量化的 30B 模型约 16GB，8B 约 5GB。">
              <div className="row">
                <input
                  className="input mono"
                  value={config.model}
                  placeholder="~/models/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf"
                  onChange={(e) => patch("model", e.target.value)}
                />
                <PickButton onClick={() => pickGguf("model")} title="选择主模型 (.gguf)" />
              </div>
            </Field>

            <Field
              label="模型别名（可选）"
              tip="对应 llama-server 的 --alias：设置后 /v1/models 返回的模型 id 就是这个别名（默认是上面的模型文件完整路径）。第三方客户端的「模型 ID」填这里设置的别名即可，更短更好记。"
            >
              <input
                className="input mono"
                value={config.modelAlias}
                placeholder={
                  config.model ? baseName(config.model).replace(/\.gguf$/i, "") : "例如 muse-glimmer-1.5（留空则用模型路径）"
                }
                onChange={(e) => patch("modelAlias", e.target.value)}
              />
            </Field>

            <div className="scan-row">
              <input
                className="input mono"
                value={modelDir}
                placeholder="模型目录，例如 ~/models"
                onChange={(e) => setModelDir(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void scanDir();
                }}
              />
              <button className="btn" onClick={scanDir} disabled={scanning}>
                {scanning ? "扫描中…" : "扫描目录"}
              </button>
            </div>
            {scanResults && scanResults.length > 0 && (
              <div className="scan-results">
                {scanResults.map((f) => {
                  return (
                    <button
                      key={f.path}
                      className="scan-item"
                      title={f.path}
                      onClick={() => {
                        if (f.kind === "model") {
                          void applyModel(f.path);
                        } else if (f.kind === "mmproj") {
                          patch("mmproj", f.path);
                        } else {
                          setConfig((c) => ({
                            ...c,
                            draftModel: f.path,
                            specType: c.specType === "none" ? "draft-dflash2" : c.specType,
                          }));
                        }
                      }}
                    >
                      <span className={`kind kind-${f.kind}`}>
                        {f.kind === "model" ? "模型" : f.kind === "mmproj" ? "视觉" : "草稿"}
                      </span>
                      <span className="scan-name">{f.name}</span>
                      <span className="scan-size">{formatBytes(f.size)}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <Field label="视觉投影 mmproj（可选）" tip="多模态视觉投影器（--mmproj），让模型能看图/视频。只跑文本就留空，能省 1–2GB 内存。">
              <div className="row">
                <input
                  className="input mono"
                  value={config.mmproj}
                  placeholder="留空则纯文本，省 1–2GB 内存"
                  onChange={(e) => patch("mmproj", e.target.value)}
                />
                <PickButton onClick={() => pickGguf("mmproj")} title="选择视觉投影 mmproj (.gguf)" />
              </div>
            </Field>
            {modelSuggestions.length > 0 && (
              <div className="suggest">
                <span>同目录：</span>
                {modelSuggestions.map((s) => (
                  <button
                    key={s.path}
                    className={`mini-chip${config.mmproj === s.path ? " active" : ""}`}
                    onClick={() => patch("mmproj", s.path)}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}

            <Field label="DFlash 草稿模型（可选）" tip="投机解码用的小模型（-md），先猜几个 token 再由主模型一次校验。与主模型使用同一量化版本；Muse Glimmer 1.5 用 dflash-* 文件，生成通常快 2–3 倍。">
              <div className="row">
                <input
                  className="input mono"
                  value={config.draftModel}
                  placeholder="dflash-*.gguf，配合投机会快 2–3 倍"
                  onChange={(e) => patch("draftModel", e.target.value)}
                />
                <PickButton onClick={() => pickGguf("draft")} title="选择草稿模型 (.gguf)" />
              </div>
            </Field>
            {draftSuggestions.length > 0 && (
              <div className="suggest">
                <span>同目录：</span>
                {draftSuggestions.map((s) => (
                  <button
                    key={s.path}
                    className={`mini-chip${config.draftModel === s.path ? " active" : ""}`}
                    onClick={() =>
                      setConfig((c) => ({
                        ...c,
                        draftModel: s.path,
                        specType: c.specType === "none" ? "draft-dflash2" : c.specType,
                      }))
                    }
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}
            <div className="grid-2">
              <Field label="投机类型" tip="--spec-type：草稿模型类型。Muse Glimmer 1.5 选 draft-dflash2，1.0 选 draft-dflash，普通小模型草稿选 draft；不用投机则选关闭。">
                <select
                  className="input"
                  value={config.specType}
                  onChange={(e) => patch("specType", e.target.value)}
                >
                  <option value="none">关闭</option>
                  <option value="draft-dflash2">draft-dflash2（Glimmer 1.5）</option>
                  <option value="draft-dflash">draft-dflash（Glimmer 1.0）</option>
                  <option value="draft">draft（普通草稿）</option>
                </select>
              </Field>
              <Field label="草稿长度 n-max" tip="--spec-draft-n-max：每次让草稿模型一次猜多少个 token。官方建议 15；太小提速有限，太大 Verify 浪费算力。">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={64}
                  value={config.specDraftNMax}
                  onChange={(e) => patch("specDraftNMax", clampInt(e.target.value, 15, 1, 64))}
                />
              </Field>
            </div>
            <p className="hint">把任意 .gguf 拖进窗口即可填入：主模型 / 含 mmproj 的进视觉投影 / 含 dflash 的进草稿模型。</p>
          </section>

          <section className="card">
            <div className="card-head">
              <h3>参数</h3>
              <span className="card-sub">启动时生效</span>
            </div>
            <div className="grid-2">
              <Field label="上下文长度 -c" tip="-c / --ctx-size：单次对话能容纳的最大 token 数（提示 + 回复）。越大 KV cache 占用越高、首次加载越慢；24GB 机器建议从 8K–32K 起步。">
                <input
                  className="input"
                  type="number"
                  min={256}
                  max={1048576}
                  step={1024}
                  value={config.ctxSize}
                  onChange={(e) => patch("ctxSize", clampInt(e.target.value, 32768, 256, 1048576))}
                />
              </Field>
              <Field label="GPU 层数 -ngl" hint="99 = 全部" tip="-ngl / --n-gpu-layers：放到 GPU 的模型层数。99 表示全部上 Metal；-1 或 0 表示全在 CPU（很慢）。">
                <input
                  className="input"
                  type="number"
                  min={-1}
                  max={999}
                  value={config.nGpuLayers}
                  onChange={(e) => patch("nGpuLayers", clampInt(e.target.value, 99, -1, 999))}
                />
              </Field>
              <Field label="Flash Attention" tip="-fa：启用 fused attention kernel，省 KV 内存且通常更快。on 强制开、off 关、auto 按硬件自动决定。">
                <select
                  className="input"
                  value={config.flashAttn}
                  onChange={(e) => patch("flashAttn", e.target.value)}
                >
                  <option value="on">on</option>
                  <option value="auto">auto</option>
                  <option value="off">off</option>
                </select>
              </Field>
              <Field label="并行槽位 -np" tip="-np / --parallel：同时服务的请求数。单用户设 1 最快，会为每个槽位各分一份上下文内存。">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={16}
                  value={config.parallel}
                  onChange={(e) => patch("parallel", clampInt(e.target.value, 1, 1, 16))}
                />
              </Field>
              <Field label="KV cache K -ctk" tip="-ctk / --cache-type-k：K cache 的存储精度。f16 默认；q8_0 省一半内存、几乎无损；q4_0 更省但可能影响质量。">
                <select
                  className="input"
                  value={config.cacheTypeK}
                  onChange={(e) => patch("cacheTypeK", e.target.value)}
                >
                  <option value="f16">f16（默认）</option>
                  <option value="q8_0">q8_0</option>
                  <option value="q4_0">q4_0</option>
                </select>
              </Field>
              <Field label="KV cache V -ctv" tip="-ctv / --cache-type-v：V cache 的存储精度，取值同 K cache。长上下文、内存紧张时设为 q8_0。">
                <select
                  className="input"
                  value={config.cacheTypeV}
                  onChange={(e) => patch("cacheTypeV", e.target.value)}
                >
                  <option value="f16">f16（默认）</option>
                  <option value="q8_0">q8_0</option>
                  <option value="q4_0">q4_0</option>
                </select>
              </Field>
              <Field label="推理强度" tip="--reasoning-effort：思考型模型（如 Muse Glimmer / Qwen）愿意花多少 token 思考。low/medium 回答更快；high/xhigh 适合编码、数学和 agent 任务；模型默认由模型自己决定。">
                <select
                  className="input"
                  value={config.reasoningEffort}
                  onChange={(e) => patch("reasoningEffort", e.target.value)}
                >
                  <option value="default">模型默认</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                </select>
              </Field>
              <Field label="Top-K" tip="--top-k：每一步只从概率最高的 K 个候选 token 里采样。越小越稳定保守，越大越发散；留空用模型默认。">
                <OptionalNumber
                  value={config.topK}
                  onChange={(v) => patch("topK", v)}
                  placeholder="默认"
                  min={0}
                  max={1000}
                />
              </Field>
              <Field label="Temperature" tip="--temp：采样温度。越低越确定（接近 0 几乎总选最高概率词），越高越随机。代码/工具调用建议 0–0.2，创作可 0.7–1.0；留空用模型默认。">
                <OptionalNumber
                  value={config.temperature}
                  onChange={(v) => patch("temperature", v)}
                  placeholder="默认"
                  step={0.05}
                  min={0}
                  max={2}
                />
              </Field>
              <Field label="Top-P" tip="--top-p：nucleus sampling 阈值，只保留累计概率达到这个值的词。0.95 表示覆盖 95% 概率质量，通常与 top-k 搭配。">
                <OptionalNumber
                  value={config.topP}
                  onChange={(v) => patch("topP", v)}
                  placeholder="默认"
                  step={0.01}
                  min={0}
                  max={1}
                />
              </Field>
            </div>

            <label className="check">
              <input
                type="checkbox"
                checked={config.jinja}
                onChange={(e) => patch("jinja", e.target.checked)}
              />
              <span>
                <strong>--jinja</strong>
                <em>使用模型内置聊天模板与工具调用（建议开启）</em>
              </span>
            </label>

            <Field label="额外参数" hint="原样追加到命令行，支持引号" tip="其他 llama-server 参数，原样追加在命令末尾，例如 --mlock、--no-mmap、--chat-template-kwargs。可以切到「等价命令」确认生成结果。">
              <textarea
                className="input mono textarea"
                rows={2}
                value={config.extraArgs}
                placeholder={`例如 --chat-template-kwargs '{"reasoning_effort":"low"}'`}
                onChange={(e) => patch("extraArgs", e.target.value)}
              />
            </Field>
          </section>

          <section className="card">
            <div className="card-head">
              <h3>预设</h3>
              <span className="card-sub">{presets.length} 个已保存</span>
            </div>

            {recommendation ? (
              <div className={`recommend${recommendation.fits ? "" : " recommend-warn"}`}>
                <div className="recommend-head">
                  <span className="recommend-badge">✦ 智能推荐</span>
                  <span className="recommend-sub">{recommendation.summary}</span>
                </div>
                <ul className="recommend-notes">
                  {recommendation.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
                <div className="row">
                  <button className="btn primary" onClick={applyRecommendation}>
                    应用推荐配置
                  </button>
                  <button className="btn" onClick={saveRecommendation}>
                    存为预设
                  </button>
                </div>
              </div>
            ) : (
              <p className="hint">选择主模型后，这里会根据模型量化、参数规模和本机内存/上下文给出推荐配置，可一键应用或存成预设。</p>
            )}

            <div className="tpl-list">
              {templates.map((t) => (
                <button key={t.id} className="tpl" onClick={() => applyTemplate(t.id)} title={t.hint}>
                  <strong>{t.label}</strong>
                  <span>{t.hint}</span>
                </button>
              ))}
            </div>
            {presets.length > 0 && (
              <div className="row">
                <select
                  className="input"
                  value={selectedPreset}
                  onChange={(e) => applyPreset(e.target.value)}
                >
                  <option value="">选择已保存的预设…</option>
                  {presets.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button className="btn danger-ghost" onClick={deletePreset} disabled={!selectedPreset}>
                  删除
                </button>
              </div>
            )}
            <div className="row">
              <input
                className="input"
                value={presetName}
                placeholder="新预设名称，例如 Glimmer 视觉"
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") savePreset();
                }}
              />
              <button className="btn" onClick={savePreset}>
                保存当前配置
              </button>
            </div>
          </section>
        </aside>

        <main className="right">
          <section className={`status-bar tone-${meta.tone}`}>
            <div className="status-left">
              <div className="status-title">
                <span className="pulse" />
                <strong>{meta.label}</strong>
                {pid !== null && <span className="pid">PID {pid}</span>}
              </div>
              <div className="status-sub">
                <span>{healthDetail || (running ? "等待 llama-server 就绪" : "配置好模型后点击启动")}</span>
              </div>
              <div className="status-url">
                <code>{serverOrigin}</code>
                <button className="link" onClick={() => doCopy(serverOrigin, "地址")}>
                  复制
                </button>
                <button
                  className="link"
                  onClick={() => {
                    openExternal(serverOrigin).catch(() => showToast("err", "无法打开浏览器"));
                  }}
                >
                  打开 Web UI
                </button>
                <button className="link" onClick={() => doCopy(`${serverOrigin}/v1`, "API 地址")}>
                  复制 /v1 地址
                </button>
                <button
                  className="link"
                  onClick={() =>
                    doCopy(
                      config.modelAlias.trim() || config.model || "model",
                      "模型 ID",
                    )
                  }
                  title="第三方客户端里「模型 ID」栏需要填写的值"
                >
                  复制模型 ID
                </button>
              </div>
            </div>
            <div className="status-actions">
              {!running ? (
                <button className="btn primary xl" onClick={startServer} disabled={busy}>
                  ▶ 启动服务器
                </button>
              ) : (
                <button className="btn danger xl" onClick={stopServer}>
                  ■ 停止服务器
                </button>
              )}
            </div>
          </section>

          <div className="tabs">
            <button className={tab === "logs" ? "active" : ""} onClick={() => setTab("logs")}>
              实时日志
              <span className="badge">{logs.length}</span>
            </button>
            <button className={tab === "command" ? "active" : ""} onClick={() => setTab("command")}>
              等价命令
            </button>
            <div className="tabs-right">
              {tab === "logs" ? (
                <>
                  <label className="mini-check">
                    <input
                      type="checkbox"
                      checked={autoScroll}
                      onChange={(e) => setAutoScroll(e.target.checked)}
                    />
                    自动滚动
                  </label>
                  <button className="btn tiny" onClick={() => setLogs([])}>
                    清空
                  </button>
                  <button className="btn tiny" onClick={() => doCopy(logText, "日志")} disabled={!logs.length}>
                    复制全部
                  </button>
                </>
              ) : (
                <button className="btn tiny" onClick={() => doCopy(preview, "命令")}>
                  复制命令
                </button>
              )}
            </div>
          </div>

          {tab === "logs" && logHint && !hintDismissed && (
            <div className="log-hint">
              <div className="log-hint-body">
                <strong>{logHint.title}</strong>
                <p>{logHint.body}</p>
              </div>
              {logHint.cmd && (
                <button className="btn tiny" onClick={() => doCopy(logHint.cmd, "升级命令")}>
                  复制升级命令
                </button>
              )}
              <button className="btn tiny" onClick={() => setHintDismissed(true)}>
                关闭
              </button>
            </div>
          )}

          {tab === "logs" ? (
            <div className="log-pane" ref={logBoxRef}>
              {logs.length === 0 ? (
                <div className="log-empty">
                  <p>还没有日志。</p>
                  <p>点击「启动服务器」后，llama-server 的输出会实时出现在这里。</p>
                </div>
              ) : (
                logs.map((l) => (
                  <div key={l.id} className={`log-line log-${l.stream}`}>
                    {l.text || " "}
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          ) : (
            <div className="cmd-pane">
              <p className="hint">
                等价于下面这条命令。LlamaDesk 只是把它表单化，启动后实际执行的就是这个。
              </p>
              <pre className="command">
                <span className="cmd-prompt">$</span> {preview || "llama-server -m /path/to/model.gguf"}
              </pre>
              <p className="hint">
                提示：启动后可以直接用 <code>http://{serverOrigin.replace(/^http:\/\//, "")}/v1</code> 作为 OpenAI
                兼容接口，任何客户端（Open WebUI、opencode、Cline 等）都能接。
              </p>
            </div>
          )}
        </main>
        </>
        )}
      </div>

      {shutdown && (
        <div className="shutdown-overlay" role="dialog" aria-modal="true" aria-label="退出应用">
          <div className="shutdown-card">
            {shutdown.phase === "stopping" ? (
              <>
                <div className="shutdown-spinner" />
                <h2>正在关闭推理服务…</h2>
                <p>正在等待 llama-server 释放显存并安全退出，请稍候。</p>
              </>
            ) : (
              <>
                <div className="shutdown-badge">✓</div>
                <h2>推理服务已关闭</h2>
                <p>
                  应用将在 <strong className="shutdown-count">{shutdown.remaining}</strong> 秒后自动退出
                </p>
                <div className="shutdown-progress">
                  <div
                    className="shutdown-progress-fill"
                    style={{ width: `${(shutdown.remaining / 30) * 100}%` }}
                  />
                </div>
                <div className="shutdown-actions">
                  <button
                    className="btn primary"
                    onClick={() => {
                      flushState();
                      quitApp();
                    }}
                  >
                    立即退出
                  </button>
                  <button className="btn" onClick={cancelShutdown}>
                    取消退出，留在应用
                  </button>
                </div>
                <p className="shutdown-note">取消后服务保持关闭状态，需要时可重新启动。</p>
              </>
            )}
          </div>
        </div>
      )}

      {toast && <div className={`toast toast-${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}
