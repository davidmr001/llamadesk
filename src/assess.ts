import type { RemoteFile } from "./types";
import { baseName, formatBytes } from "./lib";

export type Verdict = "great" | "ok" | "tight" | "no";

export interface Assessment {
  weightsBytes: number;
  kvBytes: number;
  overheadBytes: number;
  requiredBytes: number;
  usableBytes: number;
  ramBytes: number;
  ratio: number;
  verdict: Verdict;
  verdictLabel: string;
  verdictNote: string;
  paramsB: number | null;
  activeB: number | null;
  quantLabel: string;
  bits: number;
  isMoe: boolean;
  suggestions: string[];
  alt: RemoteFile | null;
  speedLow: number | null;
  speedHigh: number | null;
  ctxFitK: number | null;
  main: RemoteFile;
  mmproj: RemoteFile | null;
  draft: RemoteFile | null;
}

const GiB = 1024 * 1024 * 1024;

function fileKind(path: string): "model" | "mmproj" | "draft" | "other" {
  const lower = path.toLowerCase();
  if (!lower.endsWith(".gguf")) return "other";
  const name = baseName(path).toLowerCase();
  if (name.includes("mmproj")) return "mmproj";
  if (name.includes("dflash") || name.includes("draft")) return "draft";
  return "model";
}

export function parseParamsB(name: string): number | null {
  const m = name.match(/(?:^|[-_\s])(\d+(?:\.\d+)?)B(?=[-_.\s]|$)/i);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v > 0 && v <= 2000 ? v : null;
}

export function parseActiveB(name: string): number | null {
  const m = name.match(/(?:^|[-_\s])A(\d+(?:\.\d+)?)B(?=[-_.\s]|$)/i);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function parseQuant(name: string): { label: string; bits: number } {
  const m = name.match(/(?:^|[-_.\s])(?:UD-)?(IQ\d[A-Z0-9_]*|Q\d+[A-Z0-9_]*|BF16|FP16|F16|F32)/i);
  const label = m ? m[1].toUpperCase() : "";
  let bits = 4.5;
  if (/^(BF16|FP16|F16)$/.test(label)) bits = 16;
  else if (label === "F32") bits = 32;
  else if (label.startsWith("IQ4")) bits = 4.25;
  else if (label.startsWith("IQ3")) bits = 3.3;
  else if (label.startsWith("IQ2")) bits = 2.6;
  else if (label.startsWith("IQ1")) bits = 1.8;
  else if (label.startsWith("Q8")) bits = 8.5;
  else if (label.startsWith("Q6")) bits = 6.6;
  else if (label.startsWith("Q5")) bits = 5.5;
  else if (label.startsWith("Q4")) bits = 4.5;
  else if (label.startsWith("Q3")) bits = 3.4;
  else if (label.startsWith("Q2")) bits = 2.6;
  else if (label.startsWith("Q1")) bits = 1.8;
  return { label: label || "4bit 量化", bits };
}

const BANDWIDTH: [RegExp, number][] = [
  [/M1 Ultra/i, 800],
  [/M1 Max/i, 400],
  [/M1 Pro/i, 200],
  [/\bM1\b/i, 68],
  [/M2 Ultra/i, 800],
  [/M2 Max/i, 400],
  [/M2 Pro/i, 200],
  [/\bM2\b/i, 100],
  [/M3 Ultra/i, 800],
  [/M3 Max/i, 400],
  [/M3 Pro/i, 150],
  [/\bM3\b/i, 100],
  [/M4 Max/i, 546],
  [/M4 Pro/i, 273],
  [/\bM4\b/i, 120],
];

export function chipBandwidth(chip: string): number | null {
  for (const [re, bw] of BANDWIDTH) {
    if (re.test(chip)) return bw;
  }
  return null;
}

export interface AssessInput {
  selected: RemoteFile[];
  repoFiles: RemoteFile[];
  memoryGb: number;
  chip: string;
  ctxSize: number;
  cacheType: string;
  diskAvailableBytes?: number | null;
}

export function assessSelection(input: AssessInput): Assessment | null {
  const { selected, repoFiles, memoryGb, chip, ctxSize, cacheType, diskAvailableBytes } = input;
  const ggufSelected = selected.filter((f) => f.path.toLowerCase().endsWith(".gguf"));
  const main = ggufSelected.find((f) => fileKind(f.path) === "model");
  if (!main) return null;

  const mmproj = ggufSelected.find((f) => fileKind(f.path) === "mmproj") ?? null;
  const draft = ggufSelected.find((f) => fileKind(f.path) === "draft") ?? null;
  const allSelectedBytes = selected.reduce((s, f) => s + f.size, 0);
  const weightsBytes = ggufSelected.reduce((s, f) => s + f.size, 0);

  const mainName = baseName(main.path);
  const quant = parseQuant(mainName);
  const activeB = parseActiveB(mainName);
  let paramsB = parseParamsB(mainName);
  if (paramsB === null) {
    paramsB = (weightsBytes * 8) / (quant.bits * 1e9);
    if (paramsB > 4000 || paramsB < 0.1) paramsB = null;
  }
  const isMoe = activeB !== null && (paramsB === null || activeB < paramsB);

  const kvGbAt8k = Math.max(0.25, (paramsB ?? 30) * 0.02);
  const cacheFactor = cacheType.startsWith("q4") ? 0.3 : cacheType.startsWith("q8") ? 0.5 : 1;
  const kvBytes = (Math.max(1, ctxSize) / 8192) * kvGbAt8k * cacheFactor * GiB;
  const overheadBytes = 1.0 * GiB;
  const requiredBytes = weightsBytes + kvBytes + overheadBytes;
  const ramBytes = Math.max(1, memoryGb) * GiB;
  const usableBytes = ramBytes * 0.78;
  const ratio = requiredBytes / usableBytes;

  let verdict: Verdict;
  let verdictLabel: string;
  let verdictNote: string;
  if (ratio <= 0.72) {
    verdict = "great";
    verdictLabel = "可以流畅运行";
    verdictNote = "内存余量充足，按当前上下文和量化可以直接下载使用。";
  } else if (ratio <= 1.0) {
    verdict = "ok";
    verdictLabel = "可以运行，内存略紧";
    verdictNote = "能放下，但运行时建议关掉其他吃内存的应用，并留意 llama-server 日志里的显存占用。";
  } else if (ratio <= 1.15) {
    verdict = "tight";
    verdictLabel = "会比较吃紧";
    verdictNote = "可能触发 macOS 内存交换、明显变慢，建议降低上下文、去掉 mmproj 或换更小的量化。";
  } else {
    verdict = "no";
    verdictLabel = "不建议：大概率跑不动";
    verdictNote = "按当前选择会超出可用内存，容易卡死或加载失败。";
  }

  const suggestions: string[] = [];
  const gb = (b: number) => formatBytes(b);

  if (mmproj && ratio > 0.9) {
    suggestions.push(`视觉投影 mmproj 占 ${gb(mmproj.size)}，只做文本对话可以先不勾选它。`);
  }
  if (draft) {
    const draftText = `草稿模型 dflash 占 ${gb(draft.size)}，但它是提速关键：投机解码通常能让生成快 2–3 倍。`;
    suggestions.push(ratio > 1 ? `如果内存吃紧，可以先取消草稿模型（省 ${gb(draft.size)}），代价是生成慢 2–3 倍。` : draftText);
  }
  if (quant.bits >= 8) {
    suggestions.push(`这是 ${quant.label || "高精度"} 近似无损版本，同尺寸下 4bit 量化（约 4.5bit/权重）更实用。`);
  }

  let ctxFitK: number | null = null;
  if (ratio > 1.0) {
    const availableForKv = usableBytes * 0.98 - weightsBytes - overheadBytes;
    if (availableForKv > 0) {
      const bytesPerToken = kvBytes / Math.max(1, ctxSize);
      let fit = Math.floor(availableForKv / bytesPerToken);
      fit = Math.floor(fit / 1024) * 1024;
      if (fit >= 2048 && fit < ctxSize) {
        ctxFitK = fit / 1024;
        suggestions.push(
          `把上下文从 ${Math.round(ctxSize / 1024)}K 降到 ${ctxFitK}K 可以放进内存；或者把 KV cache 精度改成 q8_0 / q4_0。`,
        );
      }
    }
  } else if (ratio <= 0.72) {
    suggestions.push(`内存余量充足，可以把上下文调高，或改用 f16 KV cache。`);
  }

  let alt: RemoteFile | null = null;
  if (ratio > 1.0) {
    const candidates = repoFiles
      .filter((f) => fileKind(f.path) === "model" && f.path !== main.path && f.size > 0)
      .filter((f) => f.size + kvBytes + overheadBytes <= usableBytes * 0.92)
      .sort((a, b) => b.size - a.size);
    if (candidates.length > 0) {
      alt = candidates[0];
      suggestions.push(
        `这个仓库里有更适合本机的版本：${baseName(alt.path)}（${gb(alt.size)}），按同样上下文估算约占 ${gb(alt.size + kvBytes + overheadBytes)}，能放进内存。`,
      );
    } else if (verdict === "no") {
      suggestions.push(`这个仓库里没有能放进 ${memoryGb}GB 内存的 .gguf 版本，建议换更小的模型或使用更低的量化。`);
    }
  }

  if (diskAvailableBytes != null && allSelectedBytes > diskAvailableBytes) {
    suggestions.push(
      `下载盘剩余 ${gb(diskAvailableBytes)}，小于所选的 ${gb(allSelectedBytes)}，请更换保存目录或先清理空间。`,
    );
  }

  let speedLow: number | null = null;
  let speedHigh: number | null = null;
  const bw = chipBandwidth(chip);
  if (bw && paramsB) {
    const weightsGB = weightsBytes / GiB;
    const effectiveGB = isMoe && activeB ? weightsGB * (activeB / paramsB) + 0.4 : weightsGB;
    let tps = (bw * 0.55) / Math.max(0.5, effectiveGB);
    if (draft) tps *= 1.8;
    tps = Math.min(300, Math.max(0.4, tps));
    speedLow = tps * 0.75;
    speedHigh = tps * 1.25;
  }

  return {
    weightsBytes,
    kvBytes,
    overheadBytes,
    requiredBytes,
    usableBytes,
    ramBytes,
    ratio,
    verdict,
    verdictLabel,
    verdictNote,
    paramsB,
    activeB,
    quantLabel: quant.label,
    bits: quant.bits,
    isMoe,
    suggestions,
    alt,
    speedLow,
    speedHigh,
    ctxFitK,
    main,
    mmproj,
    draft,
  };
}
