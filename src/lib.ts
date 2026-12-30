import type { ServerConfig } from "./types";

export function defaultConfig(): ServerConfig {
  return {
    binary: "",
    model: "",
    modelAlias: "",
    mmproj: "",
    draftModel: "",
    specType: "none",
    specDraftNMax: 15,
    ctxSize: 32768,
    nGpuLayers: 99,
    flashAttn: "on",
    cacheTypeK: "q8_0",
    cacheTypeV: "q8_0",
    host: "127.0.0.1",
    port: 8080,
    apiKey: "",
    parallel: 1,
    jinja: true,
    reasoningEffort: "default",
    temperature: null,
    topP: null,
    topK: null,
    extraArgs: "",
  };
}

export function normalizeConfig(raw: Partial<ServerConfig> | null | undefined): ServerConfig {
  const base = defaultConfig();
  if (!raw) return base;
  const merged = { ...base, ...raw };
  if (!merged.specType) merged.specType = "none";
  if (!merged.flashAttn) merged.flashAttn = "auto";
  if (!merged.cacheTypeK) merged.cacheTypeK = "f16";
  if (!merged.cacheTypeV) merged.cacheTypeV = "f16";
  if (!merged.host) merged.host = "127.0.0.1";
  if (typeof merged.modelAlias !== "string") merged.modelAlias = "";
  if (typeof merged.apiKey !== "string") merged.apiKey = "";
  if (!merged.reasoningEffort) merged.reasoningEffort = "default";
  return merged;
}

export interface Template {
  id: string;
  label: string;
  hint: string;
  apply: (config: ServerConfig) => ServerConfig;
}

export const templates: Template[] = [
  {
    id: "glimmer-24g",
    label: "Muse Glimmer 1.5 · 24GB Mac",
    hint: "32K 上下文，q8_0 KV，开启 DFlash-2 投机解码，medium 推理强度",
    apply: (c) => ({
      ...c,
      ctxSize: 32768,
      nGpuLayers: 99,
      flashAttn: "on",
      cacheTypeK: "q8_0",
      cacheTypeV: "q8_0",
      parallel: 1,
      jinja: true,
      reasoningEffort: "medium",
      temperature: 1.0,
      topP: 0.95,
      topK: 64,
      specType: c.draftModel ? "draft-dflash2" : c.specType,
      specDraftNMax: 15,
    }),
  },
  {
    id: "coder",
    label: "编程 Agent · 128K",
    hint: "128K 上下文，high 推理强度，KV 压到 q8_0",
    apply: (c) => ({
      ...c,
      ctxSize: 131072,
      nGpuLayers: 99,
      flashAttn: "on",
      cacheTypeK: "q8_0",
      cacheTypeV: "q8_0",
      parallel: 1,
      jinja: true,
      reasoningEffort: "high",
      temperature: 1.0,
      topP: 0.95,
      topK: 64,
    }),
  },
  {
    id: "chat",
    label: "轻量对话 · 8K",
    hint: "8K 上下文，low 推理强度，省内存、首 token 更快",
    apply: (c) => ({
      ...c,
      ctxSize: 8192,
      nGpuLayers: 99,
      flashAttn: "auto",
      cacheTypeK: "f16",
      cacheTypeV: "f16",
      parallel: 1,
      jinja: true,
      reasoningEffort: "low",
      temperature: 0.7,
      topP: 0.80,
      topK: 20,
    }),
  },
];

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / Math.pow(1024, i);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function baseName(path: string): string {
  if (!path) return "";
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function dirName(path: string): string {
  if (!path) return "";
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx > 0 ? path.slice(0, idx) : path;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

export function clampInt(value: string, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
