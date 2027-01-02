/**
 * Unified KataGoPlayer running MIT-licensed KataGo ONNX models directly in the browser
 * via ONNX Runtime Web (WebGPU preferred, auto-fallback to WASM CPU).
 * Supports both gobanlens (b10c128, b12c192 Super-Brain) and kaya/katago-onnx (b28c512nbt)
 * schemas, plus user-supplied local .onnx files.
 */

import { BLACK, WHITE } from "../core/go_board.js";
import { sharedAiWorker } from "./worker_client.js";

const B10_URLS = {
  fp16: "https://huggingface.co/dlwj/gobanlens-v3/resolve/main/katago_b10c128_fp16.onnx",
  int8: "https://huggingface.co/dlwj/gobanlens-v3/resolve/main/katago_b10c128_int8.onnx",
};

const SUPERBRAIN_URLS = {
  fp16: "https://huggingface.co/dlwj/gobanlens-superbrain/resolve/main/superbrain_b12c192_fp16.onnx",
  int8: "https://huggingface.co/dlwj/gobanlens-superbrain/resolve/main/superbrain_b12c192_int8.onnx",
};

const B28_URLS = {
  uint8:
    "https://huggingface.co/kaya-go/kaya/resolve/main/kata1-b28c512nbt-s12043015936-d5616446734/kata1-b28c512nbt-s12043015936-d5616446734.uint8.onnx",
  fp16:
    "https://huggingface.co/kaya-go/kaya/resolve/main/kata1-b28c512nbt-s12043015936-d5616446734/kata1-b28c512nbt-s12043015936-d5616446734.fp16.onnx",
};

const MINI_AZGO_11_URLS = {
  fp32: new URL("../models/mini_azgo_11x11_small.onnx?v=11", import.meta.url).href,
};

const DEFAULT_EVAL_MODEL_KEY = `katago-b10c128:fp16:${B10_URLS.fp16}`;

const AUTO_RESIGN_FIELD = {
  key: "autoResign",
  label: "Auto-Resign",
  type: "select",
  default: "on",
  options: [
    { value: "on", label: "On (< 3% winrate)" },
    { value: "off", label: "Off (Play to end)" },
  ],
};

export async function evaluateWithDefaultKataGo(snapshot, { onStatus, signal } = {}) {
  const initRes = await sharedAiWorker.initModel({
    modelKey: DEFAULT_EVAL_MODEL_KEY,
    modelUrl: B10_URLS.fp16,
    preferWebGpu: true,
    label: "KataGo b10c128 (FP16)",
    onStatus,
  });
  if (signal?.aborted) return null;
  const evalRes = await sharedAiWorker.evaluate({
    modelKey: DEFAULT_EVAL_MODEL_KEY,
    snapshot,
    signal,
  });
  if (!evalRes) return null;
  return {
    ...evalRes,
    backend: evalRes.backend || initRes.backend,
    estimatorName: "KataGo b10c128",
  };
}
export class KataGoPlayer {
  constructor({ id, name, shortName, urls, defaultPrecision, defaultSims, fixedBatchSize = null, getCustomModel = null }) {
    this.id = id;
    this.name = name;
    this.shortName = shortName || name;
    this.urls = urls || null;
    this.defaultPrecision = defaultPrecision || null;
    this.defaultSims = defaultSims ?? 8;
    this.fixedBatchSize = fixedBatchSize;
    this.getCustomModel = getCustomModel;
    this.modelKey = null;
    this.backend = "WASM CPU";
    this.color = BLACK;
    this._lowWinrateStreak = 0;
    this._lastMoveCount = -1;
    this.config = {};
  }

  async init({ color, config = {}, onStatus }) {
    this.color = color ?? BLACK;
    this.config = { ...config };
    this._lowWinrateStreak = 0;
    this._lastMoveCount = -1;

    if (this.getCustomModel) {
      const custom = this.getCustomModel(color);
      if (!custom || !custom.bytes) {
        throw new Error(
          "No custom KataGo .onnx file selected yet. Choose a local .onnx file in Match Setup before starting."
        );
      }
      this.modelKey = custom.key;
      const res = await sharedAiWorker.initModel({
        modelKey: this.modelKey,
        modelBytes: custom.bytes,
        preferWebGpu: true,
        label: custom.name || "Custom KataGo ONNX",
        onStatus,
      });
      this.backend = res.backend;
      return;
    }

    const precision = this.urls[config.precision] ? config.precision : this.defaultPrecision;
    const url = this.urls[precision];
    this.modelKey = `${this.id}:${precision}:${url}`;

    try {
      const res = await sharedAiWorker.initModel({
        modelKey: this.modelKey,
        modelUrl: url,
        preferWebGpu: true,
        label: `${this.shortName} (${precision.toUpperCase()})`,
        onStatus,
      });
      this.backend = res.backend;
    } catch (err) {
      const detail = err?.message || String(err);
      throw new Error(
        `Could not load ${this.shortName} (${detail}). Check your internet connection or try a smaller model.`
      );
    }
  }

  async evaluatePosition(snapshot, { signal } = {}) {
    if (!this.modelKey) {
      throw new Error(`${this.shortName} is not initialized.`);
    }
    const res = await sharedAiWorker.evaluate({
      modelKey: this.modelKey,
      snapshot,
      signal,
    });
    if (!res) return null;
    return {
      ...res,
      backend: res.backend || this.backend,
      estimatorName: this.shortName,
    };
  }

  async chooseMove(snapshot, { signal, onProgress } = {}) {
    if (!this.modelKey) {
      throw new Error(`${this.shortName} is not initialized.`);
    }
    if (snapshot.moveCount <= this._lastMoveCount) {
      this._lowWinrateStreak = 0;
    }
    this._lastMoveCount = snapshot.moveCount;

    const n = snapshot.boardSize;
    const batchSize =
      this.fixedBatchSize != null
        ? this.fixedBatchSize
        : this.getCustomModel
        ? n >= 13
          ? 1
          : 2
        : n >= 13
        ? 2
        : 4;

    const res = await sharedAiWorker.search({
      modelKey: this.modelKey,
      snapshot,
      config: {
        sims: Number(this.config.sims ?? this.defaultSims),
        temperature: Number(this.config.temperature ?? 0.0),
        batchSize,
      },
      signal,
      onProgress,
    });
    if (!res) return null;

    const analysis = {
      ...res,
      backend: res.backend || this.backend,
    };

    if (this.config.autoResign !== "off") {
      const baseMinMoves = n >= 19 ? 60 : n >= 13 ? 35 : n >= 11 ? 26 : n >= 9 ? 20 : 12;
      const minMoves =
        (snapshot.handicap || 0) >= 2 && this.color === WHITE
          ? baseMinMoves + Math.round(baseMinMoves * 1.5)
          : baseMinMoves;
      const aiWinrate = this.color === BLACK ? res.blackWinrate : 1.0 - res.blackWinrate;
      const aiLead =
        res.blackScoreLead == null
          ? null
          : this.color === BLACK
          ? res.blackScoreLead
          : -res.blackScoreLead;
      if (snapshot.moveCount >= minMoves && aiWinrate < 0.03 && (aiLead === null || aiLead < -8.0)) {
        this._lowWinrateStreak += 1;
      } else {
        this._lowWinrateStreak = 0;
      }
      if (this._lowWinrateStreak >= 3) {
        return {
          action: "resign",
          analysis,
        };
      }
    } else {
      this._lowWinrateStreak = 0;
    }

    return {
      action: res.action,
      analysis,
    };
  }

  async dispose() {
    // Shared worker keeps ONNX session & Cache API copy alive across games
  }
}

export const kataGoB10Descriptor = {
  id: "katago-b10c128",
  name: "KataGo b10c128 (Fast)",
  shortName: "KataGo b10c128",
  category: "katago-nn",
  badge: "5.8 MB",
  description:
    "Official KataGo v8 network (kata1-b10c128, MIT) — fast downloads and smooth 19×19 play on CPU or WebGPU.",
  supportedBoardSizes: [19, 13, 11, 9, 7],
  defaultKomi: 7.5,
  settingsSchema: [
    {
      key: "sims",
      label: "Simulations",
      type: "select",
      default: 8,
      options: [
        { value: 1, label: "1 (Instant Policy)" },
        { value: 4, label: "4 (Quick)" },
        { value: 8, label: "8 (Fast · Default)" },
        { value: 16, label: "16 (Balanced)" },
        { value: 32, label: "32 (Strong)" },
        { value: 64, label: "64 (Deep)" },
        { value: 128, label: "128 (Very Deep)" },
      ],
    },
    {
      key: "precision",
      label: "Precision",
      type: "select",
      default: "fp16",
      options: [
        { value: "fp16", label: "FP16 (5.8 MB, exact)" },
        { value: "int8", label: "INT8 (3.2 MB, compact)" },
      ],
    },
    {
      key: "temperature",
      label: "Temperature",
      type: "range",
      min: 0.0,
      max: 0.5,
      step: 0.05,
      default: 0.0,
    },
    AUTO_RESIGN_FIELD,
  ],
  create: () =>
    new KataGoPlayer({
      id: "katago-b10c128",
      name: "KataGo b10c128 (Fast)",
      shortName: "KataGo b10c128",
      urls: B10_URLS,
      defaultPrecision: "fp16",
      defaultSims: 8,
    }),
};

export const kataGoSuperBrainDescriptor = {
  id: "katago-b12c192",
  name: "Super-Brain b12c192",
  shortName: "Super-Brain b12",
  category: "katago-nn",
  badge: "12 MB",
  description:
    "MCTS-distilled KataGo b12c192 trained from flagship b28c512nbt (200 visits) across 9×9–19×19 (MIT).",
  supportedBoardSizes: [19, 13, 11, 9, 7],
  defaultKomi: 7.5,
  settingsSchema: [
    {
      key: "sims",
      label: "Simulations",
      type: "select",
      default: 4,
      options: [
        { value: 1, label: "1 (Instant Policy)" },
        { value: 4, label: "4 (Fast · Default)" },
        { value: 8, label: "8 (Balanced)" },
        { value: 16, label: "16 (Strong)" },
        { value: 32, label: "32 (Deep)" },
        { value: 64, label: "64 (Very Deep)" },
      ],
    },
    {
      key: "precision",
      label: "Precision",
      type: "select",
      default: "fp16",
      options: [
        { value: "fp16", label: "FP16 (12.0 MB, exact)" },
        { value: "int8", label: "INT8 (6.1 MB, compact)" },
      ],
    },
    {
      key: "temperature",
      label: "Temperature",
      type: "range",
      min: 0.0,
      max: 0.5,
      step: 0.05,
      default: 0.0,
    },
    AUTO_RESIGN_FIELD,
  ],
  create: () =>
    new KataGoPlayer({
      id: "katago-b12c192",
      name: "Super-Brain b12c192",
      shortName: "Super-Brain b12",
      urls: SUPERBRAIN_URLS,
      defaultPrecision: "fp16",
      defaultSims: 4,
    }),
};

export const kataGoB28Descriptor = {
  id: "katago-b28c512nbt",
  name: "KataGo b28c512 (Pro)",
  shortName: "KataGo b28c512",
  category: "katago-nn",
  badge: "72 MB",
  description:
    "Official 28-block 512-channel KataGo (~14,040 Elo, MIT). 1-ply policy is already pro-strength; WebGPU recommended for multi-visit search.",
  supportedBoardSizes: [19, 13, 11, 9, 7],
  defaultKomi: 7.5,
  settingsSchema: [
    {
      key: "sims",
      label: "Simulations",
      type: "select",
      default: 1,
      options: [
        { value: 1, label: "1 (Instant Policy · Pro)" },
        { value: 4, label: "4 (Strong)" },
        { value: 8, label: "8 (Deep · WebGPU)" },
        { value: 16, label: "16 (Very Deep · WebGPU)" },
      ],
    },
    {
      key: "precision",
      label: "Precision",
      type: "select",
      default: "uint8",
      options: [
        { value: "uint8", label: "UINT8 (71.7 MB, compact)" },
        { value: "fp16", label: "FP16 (140.2 MB, WebGPU)" },
      ],
    },
    {
      key: "temperature",
      label: "Temperature",
      type: "range",
      min: 0.0,
      max: 0.5,
      step: 0.05,
      default: 0.0,
    },
    AUTO_RESIGN_FIELD,
  ],
  create: () =>
    new KataGoPlayer({
      id: "katago-b28c512nbt",
      name: "KataGo b28c512 (Pro)",
      shortName: "KataGo b28c512",
      urls: B28_URLS,
      defaultPrecision: "uint8",
      defaultSims: 1,
      fixedBatchSize: 1,
    }),
};

export const miniAzgo11SmallDescriptor = {
  id: "mini-azgo-11x11-small",
  name: "Mini-AZGo 11×11 (b8c96)",
  shortName: "Mini-AZGo 11×11",
  category: "azgo-nn",
  badge: "5.6 MB",
  description:
    "Custom-trained 8-block 96-channel 23-plane AlphaZero/KataGo ResNet v11 / m7 (4,558 pure self-play games, 38.29M evals; 9–7 vs m6, 14–2 / +338 Elo vs v8, 20–0 / 100% vs GNU Go L10 @ 128 sims, first win vs KataGo b10c128 @ 64v1). Bundled locally — instant load.",
  supportedBoardSizes: [11],
  defaultKomi: 7.5,
  settingsSchema: [
    {
      key: "sims",
      label: "Simulations",
      type: "select",
      default: 64,
      options: [
        { value: 1, label: "1 (Instant Policy)" },
        { value: 16, label: "16 (Quick)" },
        { value: 32, label: "32 (Fast)" },
        { value: 64, label: "64 (Strong · Default)" },
        { value: 128, label: "128 (Match · 95% vs GNU Go L10)" },
        { value: 256, label: "256 (Very Deep)" },
      ],
    },
    {
      key: "temperature",
      label: "Temperature",
      type: "range",
      min: 0.0,
      max: 0.5,
      step: 0.05,
      default: 0.0,
    },
    AUTO_RESIGN_FIELD,
  ],
  create: () =>
    new KataGoPlayer({
      id: "mini-azgo-11x11-small",
      name: "Mini-AZGo 11×11 (b8c96)",
      shortName: "Mini-AZGo 11×11",
      urls: MINI_AZGO_11_URLS,
      defaultPrecision: "fp32",
      defaultSims: 64,
      fixedBatchSize: 4,
    }),
};

export function createCustomKataGoDescriptor(getCustomModelForColor) {
  return {
    id: "katago-custom",
    name: "Custom KataGo / AZGo (.onnx file)",
    shortName: "Custom ONNX",
    category: "katago-custom",
    badge: "Local File",
    description:
      "Load any local ONNX model (gobanlens, kaya/katago-onnx, or mini-alphazero-go schema). Runs 100% locally in your browser.",
    supportedBoardSizes: [19, 13, 11, 9, 7],
    defaultKomi: 7.5,
    settingsSchema: [
      {
        key: "modelFile",
        label: "ONNX File",
        type: "file",
        accept: ".onnx",
        default: "",
      },
      {
        key: "sims",
        label: "Simulations",
        type: "select",
        default: 4,
        options: [
          { value: 1, label: "1 (Instant Policy)" },
          { value: 4, label: "4 (Fast)" },
          { value: 8, label: "8 (Balanced)" },
          { value: 16, label: "16 (Strong)" },
          { value: 32, label: "32 (Deep)" },
        ],
      },
      {
        key: "temperature",
        label: "Temperature",
        type: "range",
        min: 0.0,
        max: 0.5,
        step: 0.05,
        default: 0.0,
      },
      AUTO_RESIGN_FIELD,
    ],
    create: () =>
      new KataGoPlayer({
        id: "katago-custom",
        name: "Custom KataGo / AZGo (.onnx file)",
        shortName: "Custom ONNX",
        defaultSims: 4,
        getCustomModel: getCustomModelForColor,
      }),
  };
}
