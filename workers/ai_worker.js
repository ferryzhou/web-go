/**
 * ES-module Web Worker hosting ONNX Runtime Web sessions and batched PUCT MCTS
 * exclusively for KataGo ONNX models (supports both gobanlens and kaya/katago-onnx schemas).
 */

import { BLACK, GoBoard } from "../core/go_board.js";
import {
  AZGO_FEATURE_PLANES,
  decodeAzgoOutputs,
  encodeAzgoFeatures,
  isAzgoSchema,
} from "../core/azgo_features.js";
import {
  KATAGO_GLOBAL_FEATURES,
  KATAGO_SPATIAL_PLANES,
  decodeKataGoModelOutputs,
  detectKataGoSchema,
  encodeKataGoFeatures,
} from "../core/katago_features.js";
import { runBatchedPuctMcts } from "../core/mcts.js";

const ORT_VERSION = "1.31.1";
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const ORT_MODULE_URL = `${ORT_BASE}ort.all.bundle.min.mjs`;
const ORT_FALLBACK_URL = `${ORT_BASE}ort.all.min.mjs`;
const MODEL_CACHE_NAME = "webgo-katago-models-v1";

const SCHEMA_IO = {
  gobanlens: {
    binName: "bin_inputs",
    globalName: "global_inputs",
    fetches: ["policy_board", "policy_pass", "value_logits", "score_raw", "ownership"],
  },
  kaya: {
    binName: "bin_input",
    globalName: "global_input",
    fetches: ["policy", "value", "miscvalue", "ownership"],
  },
  azgo: {
    binName: "features",
    globalName: null,
    fetches: ["policy_logits", "value", "ownership", "score"],
  },
};

function detectModelSchema(inputNames = [], outputNames = []) {
  if (isAzgoSchema(inputNames, outputNames)) {
    return "azgo";
  }
  return detectKataGoSchema(inputNames, outputNames);
}

function availableFetches(session, schema) {
  const wanted = SCHEMA_IO[schema].fetches;
  if (!session.outputNames?.length) return wanted;
  return wanted.filter((name) => session.outputNames.includes(name));
}

let ortPromise = null;
const sessionCache = new Map(); // modelKey -> { session, backend, schema, inputDtype, ort }
const inflightSessions = new Map(); // modelKey -> { promise, waiters: Set<number> }
const cancelledIds = new Set();

function post(msg) {
  self.postMessage(msg);
}

function broadcastStatus(waiters, payload) {
  for (const requestId of waiters) {
    post({ type: "status", requestId, ...payload });
  }
}

function float32ToFloat16(float32Array) {
  const out = new Uint16Array(float32Array.length);
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);

  for (let i = 0; i < float32Array.length; i++) {
    view.setFloat32(0, float32Array[i], true);
    const f32 = view.getUint32(0, true);
    const sign = (f32 >>> 31) & 0x1;
    const exp = (f32 >>> 23) & 0xff;
    const frac = f32 & 0x7fffff;

    let f16;
    if (exp === 0) {
      f16 = sign << 15;
    } else if (exp === 255) {
      f16 = (sign << 15) | 0x7c00 | (frac ? 0x200 : 0);
    } else {
      const newExp = exp - 127 + 15;
      if (newExp >= 31) {
        f16 = (sign << 15) | 0x7c00;
      } else if (newExp <= 0) {
        if (newExp >= -10) {
          f16 = (sign << 15) | ((frac | 0x800000) >> (1 - newExp + 13));
        } else {
          f16 = sign << 15;
        }
      } else {
        f16 = (sign << 15) | (newExp << 10) | (frac >> 13);
      }
    }
    out[i] = f16;
  }
  return out;
}

function makeFloatTensor(ort, data, dims, inputDtype) {
  if (inputDtype === "float16") {
    return new ort.Tensor("float16", float32ToFloat16(data), dims);
  }
  return new ort.Tensor("float32", data, dims);
}

async function readTensorData(tensor) {
  if (typeof tensor.getData === "function") {
    try {
      return await tensor.getData();
    } catch {
      return tensor.data;
    }
  }
  return tensor.data;
}

function detectInputDtype(session, schema) {
  const targetName = SCHEMA_IO[schema].binName;
  try {
    const meta = session.handler?.inputMetadata;
    if (Array.isArray(meta)) {
      const hit = meta.find((m) => m.name === targetName || m.name === session.inputNames?.[0]);
      if (hit?.type === "float16") return "float16";
    }
  } catch {
    // Fallback to float32
  }
  return "float32";
}

function detectAzgoPlanes(session) {
  try {
    const meta = session.handler?.inputMetadata;
    if (Array.isArray(meta)) {
      const hit = meta.find((m) => m.name === SCHEMA_IO.azgo.binName || m.name === session.inputNames?.[0]);
      const dims = hit?.dimensions || hit?.shape;
      if (Array.isArray(dims) && Number.isInteger(dims[1]) && dims[1] > 0) {
        return dims[1];
      }
    }
  } catch {
    // Fallback to default
  }
  return AZGO_FEATURE_PLANES;
}

async function getOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      let mod;
      try {
        mod = await import(ORT_MODULE_URL);
      } catch {
        mod = await import(ORT_FALLBACK_URL);
      }
      const ort = mod.default?.InferenceSession ? mod.default : mod;
      if (ort.env?.wasm) {
        ort.env.wasm.wasmPaths = ORT_BASE;
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
      }
      return ort;
    })();
  }
  return ortPromise;
}

async function fetchModelBytesWithProgress(url, reportStatus, label) {
  let cache = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        const buf = await cached.arrayBuffer();
        if (buf.byteLength > 0) {
          reportStatus({
            phase: "cached",
            message: `Loaded ${label} from browser cache`,
            loaded: buf.byteLength,
            total: buf.byteLength,
          });
          return new Uint8Array(buf);
        }
      }
    }
  } catch {
    cache = null;
  }

  reportStatus({
    phase: "downloading",
    message: `Downloading ${label}…`,
    loaded: 0,
    total: 0,
  });

  const resp = await fetch(url, { mode: "cors", credentials: "omit" });
  if (!resp.ok) {
    throw new Error(`Failed to fetch model (${resp.status} ${resp.statusText}): ${url}`);
  }

  const total = Number.parseInt(resp.headers.get("content-length") || "0", 10) || 0;
  let bytes;

  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastReport = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      const now = performance.now();
      if (now - lastReport > 90 || (total > 0 && loaded >= total)) {
        lastReport = now;
        reportStatus({
          phase: "downloading",
          message:
            total > 0
              ? `Downloading ${label} (${(loaded / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB)`
              : `Downloading ${label} (${(loaded / 1e6).toFixed(1)} MB)`,
          loaded,
          total,
        });
      }
    }
    bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    const ab = await resp.arrayBuffer();
    bytes = new Uint8Array(ab);
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(bytes.slice().buffer, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(bytes.byteLength),
          },
        })
      );
    } catch {
      // Ignore quota / opaque storage errors on large models
    }
  }

  return bytes;
}

async function detectWebGpu() {
  try {
    if (typeof navigator === "undefined" || !navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function testSessionRun(ort, session, schema, inputDtype, azgoPlanes = AZGO_FEATURE_PLANES) {
  const io = SCHEMA_IO[schema];
  if (schema === "azgo") {
    const n = 11;
    const fT = makeFloatTensor(
      ort,
      new Float32Array(azgoPlanes * n * n),
      [1, azgoPlanes, n, n],
      inputDtype
    );
    let out;
    try {
      out = await session.run({ [io.binName]: fT }, availableFetches(session, schema));
    } finally {
      fT.dispose?.();
      if (out) {
        for (const t of Object.values(out)) t.dispose?.();
      }
    }
    return;
  }

  const n = 9;
  const bT = makeFloatTensor(
    ort,
    new Float32Array(KATAGO_SPATIAL_PLANES * n * n),
    [1, KATAGO_SPATIAL_PLANES, n, n],
    inputDtype
  );
  const gT = makeFloatTensor(
    ort,
    new Float32Array(KATAGO_GLOBAL_FEATURES),
    [1, KATAGO_GLOBAL_FEATURES],
    inputDtype
  );
  let out;
  try {
    const feeds = { [io.binName]: bT, [io.globalName]: gT };
    out = await session.run(feeds, io.fetches);
  } finally {
    bT.dispose?.();
    gT.dispose?.();
    if (out) {
      for (const t of Object.values(out)) t.dispose?.();
    }
  }
}

async function ensureSession({ requestId, modelKey, modelUrl, modelBytes, preferWebGpu, label }) {
  if (sessionCache.has(modelKey)) {
    return sessionCache.get(modelKey);
  }
  if (inflightSessions.has(modelKey)) {
    const inflight = inflightSessions.get(modelKey);
    inflight.waiters.add(requestId);
    return inflight.promise;
  }

  const waiters = new Set([requestId]);
  const reportStatus = (payload) => broadcastStatus(waiters, payload);

  const promise = (async () => {
    const ort = await getOrt();
    const displayName = label || modelKey;
    let bytes;
    if (modelBytes) {
      bytes = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
    } else {
      bytes = await fetchModelBytesWithProgress(modelUrl, reportStatus, displayName);
    }

    reportStatus({
      phase: "initializing",
      message: `Initializing ${displayName}…`,
    });

    let session = null;
    let backend = "WASM CPU";
    let schema = "gobanlens";
    let inputDtype = "float32";
    let azgoPlanes = AZGO_FEATURE_PLANES;

    if (preferWebGpu && (await detectWebGpu())) {
      try {
        session = await ort.InferenceSession.create(bytes, {
          executionProviders: ["webgpu"],
          graphOptimizationLevel: "all",
        });
        schema = detectModelSchema(session.inputNames || [], session.outputNames || []);
        inputDtype = detectInputDtype(session, schema);
        azgoPlanes = schema === "azgo" ? detectAzgoPlanes(session) : AZGO_FEATURE_PLANES;
        await testSessionRun(ort, session, schema, inputDtype, azgoPlanes);
        backend = "WebGPU";
      } catch {
        try {
          session?.release?.();
        } catch {}
        session = null;
      }
    }

    if (!session) {
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
      schema = detectModelSchema(session.inputNames || [], session.outputNames || []);
      inputDtype = detectInputDtype(session, schema);
      azgoPlanes = schema === "azgo" ? detectAzgoPlanes(session) : AZGO_FEATURE_PLANES;
      backend = "WASM CPU";
    }

    const entry = { session, backend, schema, inputDtype, azgoPlanes, ort };
    sessionCache.set(modelKey, entry);
    return entry;
  })();

  inflightSessions.set(modelKey, { promise, waiters });
  try {
    return await promise;
  } finally {
    inflightSessions.delete(modelKey);
  }
}

async function evalAzgoBatch(entry, boards) {
  const { session, inputDtype, ort } = entry;
  const io = SCHEMA_IO.azgo;
  const B = boards.length;
  const n = boards[0].boardSize;
  const nc = n * n;
  const numPlanes = entry.azgoPlanes || AZGO_FEATURE_PLANES;
  const spSize = numPlanes * nc;

  const flatFeats = new Float32Array(B * spSize);
  for (let i = 0; i < B; i++) {
    flatFeats.set(encodeAzgoFeatures(boards[i], numPlanes), i * spSize);
  }

  const featTensor = makeFloatTensor(
    ort,
    flatFeats,
    [B, numPlanes, n, n],
    inputDtype
  );
  let outputs;
  try {
    outputs = await session.run({ [io.binName]: featTensor }, availableFetches(session, "azgo"));
    const [policyLogits, value, ownership, score] = await Promise.all([
      readTensorData(outputs.policy_logits),
      readTensorData(outputs.value),
      outputs.ownership ? readTensorData(outputs.ownership) : Promise.resolve(null),
      outputs.score ? readTensorData(outputs.score) : Promise.resolve(null),
    ]);
    const decodedInput = {
      policy_logits: policyLogits,
      value,
      ownership,
      score,
    };
    const results = new Array(B);
    for (let i = 0; i < B; i++) {
      results[i] = decodeAzgoOutputs(decodedInput, n, i);
    }
    return results;
  } finally {
    featTensor.dispose?.();
    if (outputs) {
      for (const t of Object.values(outputs)) t.dispose?.();
    }
  }
}

async function evalKataGoBatch(entry, boards) {
  const { session, schema, inputDtype, ort } = entry;
  const io = SCHEMA_IO[schema];
  const B = boards.length;
  const n = boards[0].boardSize;
  const nc = n * n;
  const spSize = KATAGO_SPATIAL_PLANES * nc;

  const flatBin = new Float32Array(B * spSize);
  const flatGlob = new Float32Array(B * KATAGO_GLOBAL_FEATURES);

  for (let i = 0; i < B; i++) {
    const enc = encodeKataGoFeatures(boards[i]);
    flatBin.set(enc.binInputs, i * spSize);
    flatGlob.set(enc.globalInputs, i * KATAGO_GLOBAL_FEATURES);
  }

  const binTensor = makeFloatTensor(
    ort,
    flatBin,
    [B, KATAGO_SPATIAL_PLANES, n, n],
    inputDtype
  );
  const globTensor = makeFloatTensor(ort, flatGlob, [B, KATAGO_GLOBAL_FEATURES], inputDtype);
  let outputs;
  try {
    const feeds = { [io.binName]: binTensor, [io.globalName]: globTensor };
    outputs = await session.run(feeds, io.fetches);

    let decodedInput;
    if (schema === "kaya") {
      // Capture dims before disposing GPU-backed tensors
      const policyDims = Array.from(outputs.policy.dims || []);
      const valueDims = Array.from(outputs.value.dims || []);
      const miscDims = Array.from(outputs.miscvalue.dims || []);
      const [policyData, valueData, miscData, ownData] = await Promise.all([
        readTensorData(outputs.policy),
        readTensorData(outputs.value),
        readTensorData(outputs.miscvalue),
        outputs.ownership ? readTensorData(outputs.ownership) : Promise.resolve(null),
      ]);
      decodedInput = {
        policy: { data: policyData, dims: policyDims },
        value: { data: valueData, dims: valueDims },
        miscvalue: { data: miscData, dims: miscDims },
        ownership: ownData ? { data: ownData } : null,
      };
    } else {
      const [policyBoard, policyPass, valueLogits, scoreRaw, ownership] = await Promise.all([
        readTensorData(outputs.policy_board),
        readTensorData(outputs.policy_pass),
        readTensorData(outputs.value_logits),
        readTensorData(outputs.score_raw),
        readTensorData(outputs.ownership),
      ]);
      decodedInput = {
        policy_board: policyBoard,
        policy_pass: policyPass,
        value_logits: valueLogits,
        score_raw: scoreRaw,
        ownership,
      };
    }

    const results = new Array(B);
    for (let i = 0; i < B; i++) {
      results[i] = decodeKataGoModelOutputs(schema, decodedInput, n, i);
    }
    return results;
  } finally {
    binTensor.dispose?.();
    globTensor.dispose?.();
    if (outputs) {
      for (const t of Object.values(outputs)) t.dispose?.();
    }
  }
}

self.addEventListener("message", async (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  if (msg.type === "cancel") {
    cancelledIds.add(msg.requestId);
    return;
  }

  const { requestId } = msg;

  try {
    if (msg.type === "initModel") {
      const entry = await ensureSession(msg);
      post({
        type: "initDone",
        requestId,
        modelKey: msg.modelKey,
        backend: entry.backend,
        schema: entry.schema,
      });
      return;
    }

    if (msg.type === "search") {
      const board = GoBoard.fromSnapshot(msg.snapshot);
      const cfg = msg.config || {};
      const shouldAbort = () => cancelledIds.has(requestId);

      const entry = sessionCache.get(msg.modelKey);
      if (!entry) {
        throw new Error(`Model session not initialized: ${msg.modelKey}`);
      }

      const defaultBatch = board.boardSize >= 13 ? 2 : 4;
      const evalFn =
        entry.schema === "azgo"
          ? (boards) => evalAzgoBatch(entry, boards)
          : (boards) => evalKataGoBatch(entry, boards);
      const res = await runBatchedPuctMcts(board, evalFn, {
        numSims: cfg.sims ?? 8,
        batchSize: cfg.batchSize ?? defaultBatch,
        temperature: cfg.temperature ?? 0.0,
        cInit: cfg.cInit ?? 1.25,
        fpuReduction: cfg.fpuReduction ?? 0.2,
        shouldAbort,
        onProgress: (p) =>
          post({ type: "progress", requestId, progress: { ...p, backend: entry.backend } }),
      });

      cancelledIds.delete(requestId);
      if (!res) {
        post({ type: "cancelled", requestId });
        return;
      }
      post({ type: "result", requestId, result: { ...res, backend: entry.backend } });
      return;
    }

    if (msg.type === "evaluate") {
      const board = GoBoard.fromSnapshot(msg.snapshot);
      const entry = sessionCache.get(msg.modelKey);
      if (!entry) {
        throw new Error(`Model session not initialized: ${msg.modelKey}`);
      }

      const evalFn =
        entry.schema === "azgo"
          ? (boards) => evalAzgoBatch(entry, boards)
          : (boards) => evalKataGoBatch(entry, boards);
      const [ev] = await evalFn([board]);
      if (cancelledIds.has(requestId)) {
        cancelledIds.delete(requestId);
        post({ type: "cancelled", requestId });
        return;
      }

      const sign = board.toPlay === BLACK ? 1.0 : -1.0;
      const wrPla = Math.max(0, Math.min(1, ev.value * 0.5 + 0.5));
      const blackWinrate = board.toPlay === BLACK ? wrPla : 1.0 - wrPla;
      const blackScoreLead = ev.scoreLead != null ? ev.scoreLead * sign : null;
      let blackOwnership = null;
      if (ev.ownership) {
        blackOwnership = new Float32Array(ev.ownership.length);
        for (let i = 0; i < ev.ownership.length; i++) {
          blackOwnership[i] = Math.max(-1, Math.min(1, ev.ownership[i] * sign));
        }
      }

      cancelledIds.delete(requestId);
      post({
        type: "result",
        requestId,
        result: {
          blackWinrate,
          blackScoreLead,
          blackOwnership,
          backend: entry.backend,
        },
      });
      return;
    }
  } catch (err) {
    cancelledIds.delete(requestId);
    post({
      type: "error",
      requestId,
      message: err?.message || String(err),
    });
  }
});
