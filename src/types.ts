export interface ServerConfig {
  binary: string;
  model: string;
  modelAlias: string;
  mmproj: string;
  draftModel: string;
  specType: string;
  specDraftNMax: number;
  ctxSize: number;
  nGpuLayers: number;
  flashAttn: string;
  cacheTypeK: string;
  cacheTypeV: string;
  host: string;
  port: number;
  apiKey: string;
  parallel: number;
  jinja: boolean;
  reasoningEffort: string;
  temperature: number | null;
  topP: number | null;
  topK: number | null;
  extraArgs: string;
}

export interface Preset {
  name: string;
  config: ServerConfig;
}

export interface AppStateFile {
  config: ServerConfig | null;
  presets: Preset[];
  modelDir: string | null;
  repoEndpoint: string | null;
  downloadDir: string | null;
  theme: string | null;
}

export type ModelKind = "model" | "mmproj" | "draft";

export interface ModelFile {
  path: string;
  name: string;
  size: number;
  kind: ModelKind;
}

export interface LogLine {
  id: number;
  stream: string;
  text: string;
}

export interface BinaryCandidate {
  path: string;
  version: string;
  source: string;
}

export interface SystemInfo {
  chip: string;
  memoryGb: number;
  cpuCores: number;
  arch: string;
  osVersion: string;
  hostname: string;
}

export interface DiskInfo {
  availableBytes: number;
  totalBytes: number;
}

export interface CommandPreview {
  program: string;
  args: string[];
  command: string;
}

export interface Health {
  ok: boolean;
  detail: string;
}

export interface ServerStatus {
  running: boolean;
  pid: number | null;
}

export interface ExitPayload {
  code: number | null;
  reason: string;
}

export interface Started {
  pid: number;
  url: string;
  command: string;
}

export type Phase = "stopped" | "starting" | "loading" | "ready" | "error";
export type Tab = "logs" | "command";

export interface RemoteFile {
  path: string;
  size: number;
}

export type DownloadStatus = "queued" | "downloading" | "paused" | "done" | "skipped" | "error" | "cancelled";

export interface DownloadProgressEvent {
  file: string;
  index: number;
  totalFiles: number;
  downloaded: number;
  total: number;
  overallDownloaded: number;
  overallTotal: number;
  status: DownloadStatus;
  message: string;
}

export interface DownloadTask {
  file: string;
  status: DownloadStatus;
  downloaded: number;
  total: number;
  message?: string;
}

export type AppView = "server" | "download";

export type ThemeMode = "system" | "light" | "dark";

export interface RepoModelItem {
  id: string;
  downloads: number;
  likes: number;
  pipelineTag: string;
}
