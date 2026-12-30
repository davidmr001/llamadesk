import type { ModelFile, ServerConfig, SystemInfo } from "./types";
import { baseName, formatBytes } from "./lib";
import { parseActiveB, parseParamsB, parseQuant } from "./assess";

export interface Recommendation {
  config: Partial<ServerConfig>;
  notes: string[];
  summary: string;
  label: string;
  ctxK: number;
  kvType: string;
  fits: boolean;
}

const GiB = 1024 * 1024 * 1024;
const CTX_LADDER = [131072, 65536, 32768, 16384, 8192, 4096];

function isThinkingModel(name: string): boolean {
  return /glimmer|qwen|deepseek|reason|thinking|(?:^|[-_])r1(?:[-_.]|$)/i.test(name);
}

export function recommendForModel(
  sel: { model: string; mmproj: string; draftModel: string },
  siblings: ModelFile[],
  system: SystemInfo | null,
): Recommendation | null {
  if (!sel.model.trim()) return null;
  const name = baseName(sel.model);
  const sizeOf = (path: string) => siblings.find((s) => s.path === path)?.size ?? 0;

  const mainBytes = sizeOf(sel.model);
  const mmprojBytes = sel.mmproj ? sizeOf(sel.mmproj) : 0;
  const draftBytes = sel.draftModel ? sizeOf(sel.draftModel) : 0;

  const quant = parseQuant(name);
  let paramsB = parseParamsB(name);
  if (paramsB === null && mainBytes > 0) {
    paramsB = (mainBytes * 8) / (quant.bits * 1e9);
  }
  const activeB = parseActiveB(name);
  const ramGb = system?.memoryGb && system.memoryGb > 0 ? system.memoryGb : 8;
  const usable = ramGb * 0.78 * GiB;
  const overhead = 1.0 * GiB;
  const kvGbAt8k = Math.max(0.25, (paramsB ?? 30) * 0.02);

  const kvBytes = (ctx: number, factor: number) => (ctx / 8192) * kvGbAt8k * factor * GiB;

  const plan = (weights: number, preferF16: boolean) => {
    const budget = usable * 0.95 - weights - overhead;
    let factor = preferF16 ? 1 : 0.5;
    let kvType = preferF16 ? "f16" : "q8_0";
    if (kvBytes(8192, factor) > budget) {
      factor = 0.5;
      kvType = "q8_0";
    }
    for (const ctx of CTX_LADDER) {
      if (kvBytes(ctx, factor) <= budget) {
        return { ctx, kvType, fits: true };
      }
    }
    return { ctx: 4096, kvType: "q8_0", fits: false };
  };

  const notes: string[] = [];
  const preferF16 = (paramsB ?? 30) < 12;
  let weights = mainBytes + mmprojBytes + draftBytes;
  let picked = plan(weights, preferF16);
  let useMmproj = sel.mmproj;
  let useDraft = sel.draftModel;

  if (!picked.fits && useMmproj) {
    useMmproj = "";
    weights = mainBytes + draftBytes;
    picked = plan(weights, preferF16);
    notes.push(
      `按当前内存，视觉投影 mmproj（${formatBytes(mmprojBytes)}）放不下，建议先清空它，只跑文本。`,
    );
  }
  if (!picked.fits && useDraft) {
    useDraft = "";
    weights = mainBytes;
    picked = plan(weights, preferF16);
    notes.push(
      `去掉 mmproj 后仍偏紧，建议先不启用草稿模型（省 ${formatBytes(draftBytes)}）；生成会慢一些但能跑起来。`,
    );
  }

  const ctxH = picked.ctx / 1024;
  const thinking = isThinkingModel(name);
  const effort = thinking ? "medium" : "default";

  const isGlimmer = /glimmer/i.test(name);
  const isQwen = /qwen/i.test(name);
  const sampling: Partial<ServerConfig> = isGlimmer
    ? { temperature: 1.0, topP: 0.95, topK: 64 }
    : isQwen
      ? { temperature: 1.0, topP: 0.95, topK: 20 }
      : {};

  let specType = "none";
  if (useDraft) {
    if (/dflash/i.test(baseName(useDraft))) {
      specType = /1\.5/.test(name) && /1\.5/.test(baseName(useDraft)) ? "draft-dflash2" : "draft-dflash";
    } else {
      specType = "draft";
    }
  }

  const summary = `${name}（${quant.label}${paramsB ? ` · 约 ${paramsB.toFixed(0)}B` : ""}）→ ${ctxH}K 上下文 · ${picked.kvType} KV${useDraft ? " · DFlash 投机解码" : ""}`;

  if (activeB && paramsB && activeB < paramsB) {
    notes.push(`这是 MoE 模型（总参数 ${paramsB.toFixed(0)}B，每 token 只激活约 ${activeB}B），生成会比同尺寸稠密模型快很多。`);
  }
  if (!thinking) {
    notes.push("未识别为思考型模型，推理强度保持模型默认。");
  } else {
    notes.push("思考型模型默认思考消耗较大，推荐 medium 强度：日常更快，需要深度推理时再手动切到 high / xhigh。");
  }
  if (useDraft) {
    notes.push("同目录已选择草稿模型，已打开 DFlash 投机解码（n-max 15），通常能让生成快 2–3 倍。");
  }
  if (!picked.fits) {
    notes.push(
      `即使按最低配置估算仍超出可用内存（约 ${formatBytes(usable)}），建议改用更小的量化版本或更小的模型。`,
    );
  } else {
    notes.push(
      `预计运行时占用约 ${formatBytes(weights + kvBytes(picked.ctx, picked.kvType === "f16" ? 1 : 0.5) + overhead)}，可用约 ${formatBytes(usable)}。`,
    );
  }

  return {
    config: {
      mmproj: useMmproj,
      specType,
      specDraftNMax: 15,
      ctxSize: picked.ctx,
      nGpuLayers: 99,
      flashAttn: "on",
      cacheTypeK: picked.kvType,
      cacheTypeV: picked.kvType,
      parallel: 1,
      jinja: true,
      reasoningEffort: effort,
      ...sampling,
    },
    notes,
    summary,
    label: `${name.replace(/\.gguf$/i, "")} · 推荐`,
    ctxK: ctxH,
    kvType: picked.kvType,
    fits: picked.fits,
  };
}
