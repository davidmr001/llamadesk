import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, listen, openExternal, pickFile } from "./api";
import type { DiskInfo, DownloadProgressEvent, DownloadStatus, DownloadTask, RemoteFile, RepoModelItem, SystemInfo } from "./types";
import { baseName, formatBytes } from "./lib";
import { assessSelection } from "./assess";
import { PickButton } from "./Icons";

interface Props {
  endpoint: string;
  onEndpointChange: (v: string) => void;
  dir: string;
  onDirChange: (v: string) => void;
  onUseFile: (path: string) => void;
  onToast: (kind: "ok" | "err" | "info", text: string) => void;
  system: SystemInfo | null;
  ctxSize: number;
  cacheType: string;
  onCtxSizeChange: (v: number) => void;
}

interface TipProps {
  text: string;
}

function Tip({ text }: TipProps) {
  return (
    <span className="tip" tabIndex={0} data-tip={text}>
      ?
    </span>
  );
}

function normalizeRepo(input: string): string {
  let s = input.trim();
  if (!s) return "";
  if (s.includes("://")) {
    try {
      const url = new URL(s);
      const segs = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
      if (segs.length >= 2) s = segs.slice(0, 2).join("/");
      else s = segs.join("/");
    } catch {
      /* keep raw */
    }
  }
  return s.replace(/^\/+|\/+$/g, "").replace(/\/tree\/.*$/, "");
}

function kindOf(path: string): "model" | "mmproj" | "draft" | "other" {
  const lower = path.toLowerCase();
  if (!lower.endsWith(".gguf")) return "other";
  const name = baseName(path).toLowerCase();
  if (name.includes("mmproj")) return "mmproj";
  if (name.includes("dflash") || name.includes("draft")) return "draft";
  return "model";
}

function repoPageUrl(host: string, repo: string): string {
  const id = repo
    .trim()
    .replace(/^https?:\/\/[^/]+\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  const clean = id.split("/").filter(Boolean).slice(0, 2).join("/");
  return clean ? `${host}/${clean}` : host;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const STATUS_TEXT: Record<DownloadStatus, string> = {
  queued: "排队中",
  downloading: "下载中",
  paused: "已暂停",
  done: "已完成",
  skipped: "已存在，跳过",
  error: "失败",
  cancelled: "已取消",
};

export default function DownloadView({
  endpoint,
  onEndpointChange,
  dir,
  onDirChange,
  onUseFile,
  onToast,
  system,
  ctxSize,
  cacheType,
  onCtxSizeChange,
}: Props) {
  const [repo, setRepo] = useState("");
  const [token, setToken] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState("");
  const [files, setFiles] = useState<RemoteFile[] | null>(null);
  const [loadedRepo, setLoadedRepo] = useState("");
  const [suggestions, setSuggestions] = useState<RepoModelItem[]>([]);
  const [showSuggest, setShowSuggest] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [highlight, setHighlight] = useState(-1);
  const [suggestBox, setSuggestBox] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const repoInputRef = useRef<HTMLInputElement | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState("");

  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [taskSelected, setTaskSelected] = useState<string[]>([]);
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [overall, setOverall] = useState({ done: 0, total: 0 });
  const [speed, setSpeed] = useState(0);
  const [dlError, setDlError] = useState("");
  const [resolvedDir, setResolvedDir] = useState("");
  const [disk, setDisk] = useState<DiskInfo | null>(null);

  const speedRef = useRef({ t: 0, bytes: 0 });

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(async () => {
      try {
        const info = await invoke<DiskInfo | null>("disk_info", { path: dir });
        if (alive) setDisk(info);
      } catch {
        if (alive) setDisk(null);
      }
    }, 400);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [dir]);

  useEffect(() => {
    if (!showSuggest) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (repoInputRef.current?.contains(t)) return;
      if ((t as HTMLElement).closest?.(".repo-suggest")) return;
      setShowSuggest(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [showSuggest]);

  useEffect(() => {
    if (!showSuggest) {
      setSuggestBox(null);
      return;
    }
    const place = () => {
      const el = repoInputRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const spaceBelow = window.innerHeight - r.bottom - 16;
      const spaceAbove = r.top - 16;
      const below = spaceBelow >= 180 || spaceBelow >= spaceAbove;
      const maxHeight = Math.max(120, Math.min(320, below ? spaceBelow : spaceAbove));
      setSuggestBox({
        left: r.left,
        top: below ? r.bottom + 4 : Math.max(8, r.top - 4 - maxHeight),
        width: r.width,
        maxHeight,
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [showSuggest]);

  useEffect(() => {
    if (!showSuggest) return;
    let alive = true;
    setSearching(true);
    setSearchError("");
    const t = window.setTimeout(async () => {
      try {
        const res = await invoke<RepoModelItem[]>("search_repo_models", {
          endpoint,
          query: repo,
          token: token.trim() || null,
        });
        if (!alive) return;
        setSuggestions(res);
        setHighlight(-1);
      } catch (e) {
        if (alive) {
          setSuggestions([]);
          setSearchError(String(e));
        }
      } finally {
        if (alive) setSearching(false);
      }
    }, 280);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [repo, endpoint, token, showSuggest]);

  useEffect(() => {
    const unProgress = listen<DownloadProgressEvent>("download-progress", (e) => {
      const p = e.payload;
      setTasks((prev) => {
        const next = [...prev];
        const idx = next.findIndex((t) => t.file === p.file);
        const item: DownloadTask = {
          file: p.file,
          status: p.status,
          downloaded: p.downloaded,
          total: p.total,
          message: p.message,
        };
        if (idx >= 0) next[idx] = { ...next[idx], ...item };
        else next.push(item);
        return next;
      });
      setOverall({ done: p.overallDownloaded, total: p.overallTotal });
      const now = performance.now();
      const last = speedRef.current;
      if (last.t === 0) {
        speedRef.current = { t: now, bytes: p.overallDownloaded };
      } else if (now - last.t >= 400) {
        const dt = (now - last.t) / 1000;
        setSpeed(Math.max(0, (p.overallDownloaded - last.bytes) / dt));
        speedRef.current = { t: now, bytes: p.overallDownloaded };
      }
      if (p.status === "paused") setPaused(true);
      else if (p.status === "downloading" || p.status === "done") setPaused(false);
      if (p.status === "error") {
        setActive(false);
        setDlError(p.message || "下载失败");
      }
    });
    const unErr = listen<string>("download-error", (e) => {
      setActive(false);
      setDlError(e.payload);
      onToast("err", e.payload);
    });
    const unDone = listen<number>("download-finished", () => {
      setActive(false);
      setPaused(false);
      setSpeed(0);
      onToast("ok", "全部文件下载完成");
    });
    return () => {
      unProgress.then((f) => f());
      unErr.then((f) => f());
      unDone.then((f) => f());
    };
  }, [onToast]);

  const openRepoPage = (host: string) => {
    onEndpointChange(host);
    openExternal(repoPageUrl(host, repo)).catch(() => {});
  };

  const loadFiles = async () => {
    const normalized = normalizeRepo(repo);
    if (!normalized) {
      setListError("请填写模型仓库 ID，例如 meta-models/Muse-Glimmer-1.5-30B-GGUF");
      return;
    }
    setRepo(normalized);
    setLoadingList(true);
    setListError("");
    setFiles(null);
    setSelected([]);
    try {
      const res = await invoke<RemoteFile[]>("list_repo_files", {
        endpoint,
        repo: normalized,
        token: token.trim() || null,
      });
      setFiles(res);
      setLoadedRepo(normalized);
      if (res.length === 0) setListError("该仓库没有任何文件");
    } catch (e) {
      setListError(String(e));
    } finally {
      setLoadingList(false);
    }
  };

  const toggle = (path: string) => {
    setSelected((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
  };

  const visible = useMemo(() => {
    if (!files) return [];
    const f = filter.trim().toLowerCase();
    return f ? files.filter((file) => file.path.toLowerCase().includes(f)) : files;
  }, [files, filter]);

  const selectedFiles = useMemo(() => {
    if (!files) return [];
    const set = new Set(selected);
    return files.filter((f) => set.has(f.path));
  }, [files, selected]);

  const selectedBytes = useMemo(() => selectedFiles.reduce((sum, f) => sum + f.size, 0), [selectedFiles]);

  const selectVisible = (mode: "all" | "gguf" | "none") => {
    setSelected((prev) => {
      const vis = new Set(visible.map((f) => f.path));
      const rest = prev.filter((p) => !vis.has(p));
      if (mode === "none") return rest;
      const add = mode === "all" ? visible : visible.filter((f) => kindOf(f.path) !== "other");
      return [...rest, ...add.map((f) => f.path)];
    });
  };

  const startDownload = async () => {
    if (selectedFiles.length === 0) return;
    setDlError("");
    setPaused(false);
    setSpeed(0);
    setOverall({ done: 0, total: selectedFiles.reduce((s, f) => s + f.size, 0) });
    speedRef.current = { t: 0, bytes: 0 };
    setTasks(selectedFiles.map((f) => ({ file: f.path, status: "queued", downloaded: 0, total: f.size })));
    setTaskSelected([]);
    setActive(true);
    try {
      const resolved = await invoke<string>("start_download", {
        request: {
          endpoint,
          repo: loadedRepo,
          files: selectedFiles,
          targetDir: dir,
          token: token.trim() || null,
        },
      });
      setResolvedDir(resolved);
    } catch (e) {
      setActive(false);
      setDlError(String(e));
      onToast("err", String(e));
    }
  };

  const toggleTask = (file: string) => {
    setTaskSelected((prev) => (prev.includes(file) ? prev.filter((p) => p !== file) : [...prev, file]));
  };

  const selectAllTasks = () => setTaskSelected(tasks.map((t) => t.file));
  const clearTaskSelection = () => setTaskSelected([]);

  const deleteTaskFiles = async () => {
    const targets = tasks.filter((t) => taskSelected.includes(t.file)).map((t) => t.file);
    if (targets.length === 0) return;
    if (!resolvedDir) {
      onToast("err", "缺少保存目录，无法删除文件");
      return;
    }
    if (!window.confirm(`确定删除所选的 ${targets.length} 个文件吗？本地已下载的文件和 .part 临时文件都会被删除。`)) return;
    try {
      await invoke<string[]>("delete_download_files", { targetDir: resolvedDir, files: targets });
      setTasks((prev) => prev.filter((t) => !targets.includes(t.file)));
      setTaskSelected((prev) => prev.filter((p) => !targets.includes(p)));
      onToast("ok", `已删除 ${targets.length} 个文件`);
    } catch (e) {
      setDlError(String(e));
      onToast("err", String(e));
    }
  };

  const pauseDownload = async () => {
    try {
      await invoke("pause_download");
      setPaused(true);
    } catch {
      /* ignore */
    }
  };

  const resumeDownload = async () => {
    try {
      await invoke("resume_download");
      setPaused(false);
    } catch {
      /* ignore */
    }
  };

  const cancelDownload = async () => {
    try {
      await invoke("cancel_download");
    } catch {
      /* ignore */
    }
    setActive(false);
    setPaused(false);
    setTasks((prev) =>
      prev.map((t) =>
        t.status === "downloading" || t.status === "queued" || t.status === "paused"
          ? { ...t, status: "cancelled", message: "已取消" }
          : t,
      ),
    );
  };

  const assessment = useMemo(
    () =>
      system
        ? assessSelection({
            selected: selectedFiles,
            repoFiles: files ?? [],
            memoryGb: system.memoryGb,
            chip: system.chip,
            ctxSize,
            cacheType: cacheType || "f16",
            diskAvailableBytes: disk?.availableBytes ?? null,
          })
        : null,
    [system, selectedFiles, files, ctxSize, cacheType, disk],
  );

  const pct = overall.total > 0 ? Math.min(100, (overall.done / overall.total) * 100) : 0;
  const ggufCount = files ? files.filter((f) => f.path.toLowerCase().endsWith(".gguf")).length : 0;

  return (
    <div className="dl-page">
      <section className="card">
        <div className="card-head">
          <h3>模型仓库</h3>
          <span className="card-sub">Hugging Face 或镜像站</span>
        </div>

        <div className="grid-2">
          <label className="field">
            <span className="field-label">
              <span className="label-text">
                仓库地址
                <Tip text="Hugging Face 主站填 https://huggingface.co；国内网络可用镜像 https://hf-mirror.com 。列表与下载都会通过这个地址。" />
              </span>
            </span>
            <div className="row">
              <input
                className="input mono"
                value={endpoint}
                placeholder="https://hf-mirror.com"
                onChange={(e) => onEndpointChange(e.target.value)}
              />
            </div>
          </label>
          <label className="field">
            <span className="field-label">
              <span className="label-text">
                仓库 ID
                <Tip text="Hugging Face 仓库的 owner/repo，例如 meta-models/Muse-Glimmer-1.5-30B-GGUF。直接粘贴整条仓库链接也可以。" />
              </span>
            </span>
            <div className="repo-combo">
              <input
                ref={repoInputRef}
                className="input mono"
                value={repo}
                placeholder="搜索模型名，如 Muse-Glimmer / Qwen3，或粘贴 owner/repo"
                onFocus={() => setShowSuggest(true)}
                onClick={() => setShowSuggest(true)}
                onBlur={() => window.setTimeout(() => setShowSuggest(false), 160)}
                onChange={(e) => {
                  setRepo(e.target.value);
                  setShowSuggest(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setShowSuggest(false);
                    return;
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (!showSuggest) setShowSuggest(true);
                    setHighlight((h) => Math.min(suggestions.length - 1, h + 1));
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setHighlight((h) => Math.max(0, h - 1));
                    return;
                  }
                  if (e.key === "Enter") {
                    if (showSuggest && highlight >= 0 && suggestions[highlight]) {
                      setRepo(suggestions[highlight].id);
                      setShowSuggest(false);
                    } else {
                      void loadFiles();
                    }
                  }
                }}
              />
              {showSuggest &&
                suggestBox &&
                createPortal(
                <div
                  className="repo-suggest"
                  style={{
                    left: suggestBox.left,
                    top: suggestBox.top,
                    width: suggestBox.width,
                    maxHeight: suggestBox.maxHeight,
                  }}
                >
                  {searching && suggestions.length === 0 ? (
                    <div className="repo-suggest-empty">搜索中…</div>
                  ) : searchError ? (
                    <div className="repo-suggest-empty repo-suggest-err">{searchError}</div>
                  ) : suggestions.length === 0 ? (
                    <div className="repo-suggest-empty">
                      {repo.trim() ? "没有匹配的 GGUF 仓库，可直接输入 owner/repo 后按 Enter" : "暂无结果"}
                    </div>
                  ) : (
                    suggestions.map((item, idx) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`repo-suggest-item${idx === highlight ? " active" : ""}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setHighlight(idx)}
                        onClick={() => {
                          setRepo(item.id);
                          setShowSuggest(false);
                        }}
                      >
                        <span className="repo-suggest-id">{item.id}</span>
                        <span className="repo-suggest-meta">
                          {formatCompact(item.downloads)} 下载 · {formatCompact(item.likes)} 赞
                        </span>
                      </button>
                    ))
                  )}
                </div>,
                document.body,
              )}
            </div>
          </label>
        </div>

        <div className="row wrap">
          <button
            className={`mini-chip${endpoint.includes("hf-mirror.com") ? " active" : ""}`}
            title={`在默认浏览器中打开 ${repoPageUrl("https://hf-mirror.com", repo)}`}
            onClick={() => openRepoPage("https://hf-mirror.com")}
          >
            hf-mirror.com（镜像）
          </button>
          <button
            className={`mini-chip${endpoint.includes("huggingface.co") ? " active" : ""}`}
            title={`在默认浏览器中打开 ${repoPageUrl("https://huggingface.co", repo)}`}
            onClick={() => openRepoPage("https://huggingface.co")}
          >
            huggingface.co（官方）
          </button>
          <span className="grow" />
          <button className="btn primary" onClick={loadFiles} disabled={loadingList || active}>
            {loadingList ? "加载中…" : "加载文件列表"}
          </button>
        </div>

        <div className="grid-2">
          <label className="field">
            <span className="field-label">
              <span className="label-text">
                访问令牌（可选）
                <Tip text="仅用于需要授权或许可的仓库（如 gated 模型）。只保存在本次会话内存中，不写入配置文件。" />
              </span>
            </span>
            <input
              className="input mono"
              type="password"
              value={token}
              placeholder="hf_xxxxxxxx，可留空"
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">
              <span className="label-text">
                保存到目录
                <Tip text="下载的 GGUF 文件保存位置，支持 ~ 开头；与「启动服务」里的模型目录保持一致，下载完可直接设为模型。" />
              </span>
            </span>
            <div className="row">
              <input
                className="input mono"
                value={dir}
                placeholder="~/models"
                onChange={(e) => onDirChange(e.target.value)}
              />
              <PickButton
                title="选择模型保存目录"
                onClick={async () => {
                  const picked = await pickFile({ directory: true, title: "选择模型保存目录" });
                  if (picked) onDirChange(picked);
                }}
              />
            </div>
          </label>
        </div>

        {listError && <p className="error-line">{listError}</p>}
      </section>

      <section className="card">
        <div className="card-head">
          <h3>本机配置与运行评估</h3>
          <span className="card-sub">基于 llama.cpp · Metal 的粗略估算</span>
        </div>

        <div className="hw-layout">
          <div className="hw-specs">
            <div className="hw-item">
              <span>芯片</span>
              <strong>{system?.chip || "检测中…"}</strong>
            </div>
            <div className="hw-item">
              <span>统一内存</span>
              <strong>{system ? `${system.memoryGb} GB` : "—"}</strong>
            </div>
            <div className="hw-item">
              <span>CPU</span>
              <strong>{system ? `${system.cpuCores} 核 · ${system.arch}` : "—"}</strong>
            </div>
            <div className="hw-item">
              <span>系统</span>
              <strong>{system?.osVersion || "—"}</strong>
            </div>
            <div className="hw-item">
              <span>下载盘剩余</span>
              <strong>{disk ? formatBytes(disk.availableBytes) : "—"}</strong>
            </div>
          </div>

          <div className="hw-assessment">
            {!assessment ? (
              <div className="hw-empty">
                在下方「选择要下载的文件」里勾选主模型（可再加 mmproj / dflash），这里会实时估算内存占用、能不能跑起来以及大概速度。
              </div>
            ) : (
              <>
                <div className="hw-verdict-row">
                  <span key={assessment.verdict} className={`verdict verdict-${assessment.verdict}`}>
                    {assessment.verdictLabel}
                  </span>
                  <span className="hw-ratio">
                    预计需要 {formatBytes(assessment.requiredBytes)} / 可用约 {formatBytes(assessment.usableBytes)}
                    （总内存的 78%）
                  </span>
                </div>

                <div
                  className="mem-bar"
                  title={`权重 ${formatBytes(assessment.weightsBytes)} · KV ${formatBytes(assessment.kvBytes)} · 开销 ${formatBytes(assessment.overheadBytes)}`}
                >
                  {(() => {
                    const denom = Math.max(assessment.usableBytes, assessment.requiredBytes);
                    const p = (b: number) => `${Math.max(0, (b / denom) * 100)}%`;
                    return (
                      <>
                        <div className="mem-weights" style={{ width: p(assessment.weightsBytes) }} />
                        <div className="mem-kv" style={{ width: p(assessment.kvBytes) }} />
                        <div className="mem-over" style={{ width: p(assessment.overheadBytes) }} />
                        {assessment.requiredBytes > assessment.usableBytes && (
                          <div className="mem-limit" style={{ left: `${(assessment.usableBytes / denom) * 100}%` }} />
                        )}
                      </>
                    );
                  })()}
                </div>

                <div className="mem-legend">
                  <span>
                    <i className="dot dot-weights" />
                    权重 {formatBytes(assessment.weightsBytes)}
                  </span>
                  <span>
                    <i className="dot dot-kv" />
                    KV cache（{Math.round(ctxSize / 1024)}K · {cacheType || "f16"}）≈ {formatBytes(assessment.kvBytes)}
                  </span>
                  <span>
                    <i className="dot dot-over" />
                    运行时开销 ≈ {formatBytes(assessment.overheadBytes)}
                  </span>
                </div>

                <p className="hw-note">{assessment.verdictNote}</p>

                {assessment.speedLow !== null && assessment.speedHigh !== null && (
                  <p className="hw-note hw-speed">
                    预计生成速度约 {assessment.speedLow.toFixed(1)}–{assessment.speedHigh.toFixed(1)} tok/s（按 {system?.chip || "本机"} 内存带宽粗估{assessment.isMoe && assessment.activeB ? `，MoE 仅激活 ${assessment.activeB}B` : ""}
                    {assessment.draft ? "，含 DFlash 投机解码" : ""}）
                  </p>
                )}

                {assessment.suggestions.length > 0 && (
                  <ul className="hw-suggestions">
                    {assessment.suggestions.map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>

        <div className="row wrap hw-ctx-row">
          <span className="hw-ctx-label">评估基准上下文（同步到启动配置）</span>
          {[8192, 32768, 131072].map((v) => (
            <button
              key={v}
              className={`mini-chip${ctxSize === v ? " active" : ""}`}
              onClick={() => onCtxSizeChange(v)}
            >
              {v / 1024}K
            </button>
          ))}
          <span className="hint">
            估算假设：可用内存 = 总内存的 78%，另加 1.0GB 运行时开销；KV cache 按参数量与上下文粗估，实际以 llama-server 加载后的日志为准。
          </span>
        </div>
      </section>

      <section className="card dl-files">
        <div className="card-head">
          <h3>选择要下载的文件</h3>
          <span className="card-sub">
            {files ? `${loadedRepo} · ${files.length} 个文件（其中 ${ggufCount} 个 .gguf）` : "先加载仓库"}
          </span>
        </div>

        {!files ? (
          <div className="dl-empty">
            在仓库 ID 输入框里输入关键字即可搜索并下拉选择仓库，也可直接粘贴 <code>owner/repo</code>，然后点击「加载文件列表」。常用示例：<code>meta-models/Muse-Glimmer-1.5-30B-GGUF</code>、
            <code>unsloth/Muse-Glimmer-1.5-30B-GGUF</code>
          </div>
        ) : (
          <>
            <div className="row">
              <input
                className="input"
                placeholder="按文件名过滤，例如 Q4_K 或 mmproj"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              <button className="btn tiny" onClick={() => selectVisible("all")}>
                全选
              </button>
              <button className="btn tiny" onClick={() => selectVisible("gguf")}>
                全选 .gguf
              </button>
              <button className="btn tiny" onClick={() => selectVisible("none")}>
                清空
              </button>
            </div>

            <div className="remote-list">
              {visible.map((f) => {
                const kind = kindOf(f.path);
                const checked = selected.includes(f.path);
                return (
                  <label key={f.path} className={`remote-item${checked ? " checked" : ""}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(f.path)} />
                    <span className={`kind kind-${kind === "other" ? "model" : kind}`}>
                      {kind === "model" ? "模型" : kind === "mmproj" ? "视觉" : kind === "draft" ? "草稿" : "其他"}
                    </span>
                    <span className="remote-name" title={f.path}>
                      {f.path}
                    </span>
                    <span className="remote-size">{f.size > 0 ? formatBytes(f.size) : "—"}</span>
                  </label>
                );
              })}
              {visible.length === 0 && <div className="dl-empty">没有匹配的文件</div>}
            </div>

            <div className="row wrap">
              <span className="hint">
                已选 {selectedFiles.length} 个文件，共 {formatBytes(selectedBytes)}
                {selectedFiles.length > 0 && " · 主模型通常选一个量化版本，按需再加 mmproj / dflash"}
              </span>
              <span className="grow" />
              <button
                className="btn primary"
                onClick={startDownload}
                disabled={active || selectedFiles.length === 0}
              >
                {active ? "下载中…" : `⬇ 下载所选（${selectedFiles.length}）`}
              </button>
            </div>
          </>
        )}
      </section>

      {(tasks.length > 0 || dlError) && (
        <section className="card">
          <div className="card-head">
            <h3>下载任务</h3>
            <span className="card-sub">
              {resolvedDir ? `保存到 ${resolvedDir}` : "等待分配任务"}
            </span>
          </div>

          {dlError && <p className="error-line">{dlError}</p>}

          {tasks.length > 0 && (
            <>
              <div className="progress-head">
                <span>
                  {formatBytes(overall.done)} / {formatBytes(overall.total)}
                </span>
                <span>
                  {pct.toFixed(1)}%
                  {active && paused ? " · 已暂停" : active && speed > 0 ? ` · ${formatBytes(speed)}/s` : ""}
                </span>
              </div>
              <div className="progress">
                <div className={`progress-fill${active && !paused ? " active" : ""}`} style={{ width: `${pct}%` }} />
              </div>

              <div className="row wrap task-tools">
                <span className="hint">勾选任务可删除已下载的文件</span>
                <span className="grow" />
                <button className="btn tiny" onClick={selectAllTasks} disabled={tasks.length === 0}>
                  全选任务
                </button>
                <button className="btn tiny" onClick={clearTaskSelection} disabled={taskSelected.length === 0}>
                  清空选择
                </button>
                <button
                  className="btn tiny danger"
                  onClick={deleteTaskFiles}
                  disabled={active || taskSelected.length === 0}
                >
                  删除所选文件（{taskSelected.length}）
                </button>
              </div>

              <div className="task-list">
                {tasks.map((t) => {
                  const kind = kindOf(t.file);
                  const tpct = t.total > 0 ? Math.min(100, (t.downloaded / t.total) * 100) : 0;
                  const done = t.status === "done" || t.status === "skipped";
                  return (
                    <div key={t.file} className={`task-item status-${t.status}`}>
                      <div className="task-top">
                        <input
                          type="checkbox"
                          className="task-check"
                          checked={taskSelected.includes(t.file)}
                          disabled={active}
                          title="选择该任务以删除本地文件"
                          onChange={() => toggleTask(t.file)}
                        />
                        <span className="task-icon">
                          {t.status === "done" || t.status === "skipped"
                            ? "✓"
                            : t.status === "error"
                              ? "✕"
                              : t.status === "cancelled"
                                ? "−"
                                : t.status === "paused"
                                  ? "‖"
                                  : t.status === "downloading"
                                    ? "↓"
                                    : "…"}
                        </span>
                        <span className="task-name" title={t.file}>
                          {t.file}
                        </span>
                        <span className="task-status">
                          {STATUS_TEXT[t.status]}
                          {t.status === "downloading" && t.total > 0 ? ` ${tpct.toFixed(0)}%` : ""}
                        </span>
                        {done && resolvedDir && (
                          <button
                            className="btn tiny"
                            title={kind === "model" ? "设为启动服务的主模型" : kind === "mmproj" ? "设为视觉投影" : "设为草稿模型"}
                            onClick={() => onUseFile(`${resolvedDir}/${t.file}`)}
                          >
                            {kind === "model" ? "设为模型" : kind === "mmproj" ? "设为视觉投影" : kind === "draft" ? "设为草稿" : "填入配置"}
                          </button>
                        )}
                      </div>
                      {(t.status === "downloading" || t.status === "paused") && (
                        <div className="progress thin">
                          <div
                            className={`progress-fill${t.status === "downloading" ? " active" : ""}`}
                            style={{ width: `${tpct}%` }}
                          />
                        </div>
                      )}
                      {(t.status === "error" || t.status === "cancelled" || t.status === "paused") && t.message && (
                        <div className="task-msg">{t.message}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div className="row wrap">
            <span className="hint">
              暂停会保留 .part 文件，继续时用 HTTP Range 断点续传；取消会删除 .part；中断后重新下载同一文件也会从 .part 续传；已存在且大小一致的文件会自动跳过。
            </span>
            <span className="grow" />
            {active && (
              <button className="btn" onClick={paused ? resumeDownload : pauseDownload}>
                {paused ? "▶ 继续下载" : "‖ 暂停"}
              </button>
            )}
            {active && (
              <button className="btn danger" onClick={cancelDownload}>
                ■ 取消下载
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
