import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BLACK,
  GoBoard,
  WHITE,
  actionToGtp,
  detectDeadStonesFromOwnership,
  exportSgf,
  getHandicapPoints,
  gtpToAction,
  hashToHex,
  maxHandicapForBoardSize,
} from "../core/go_board.js";
import {
  KATAGO_GLOBAL_FEATURES,
  KATAGO_SPATIAL_PLANES,
  analyzeLadders,
  computeKomiParityWave,
  decodeKataGoModelOutputs,
  decodeKataGoOutputs,
  decodeKayaKataGoOutputs,
  detectKataGoSchema,
  encodeKataGoFeatures,
} from "../core/katago_features.js";
import {
  AZGO_FEATURE_PLANES,
  decodeAzgoOutputs,
  encodeAzgoFeatures,
  isAzgoSchema,
} from "../core/azgo_features.js";
import { runBatchedPuctMcts } from "../core/mcts.js";
import { GameController } from "../core/game_controller.js";
import { PlayerRegistry } from "../core/player_interface.js";
import { humanPlayerDescriptor } from "../players/human_player.js";
import { createDefaultRegistry } from "../players/register_players.js";
import { KataGoPlayer } from "../players/katago_player.js";
import { sharedAiWorker } from "../players/worker_client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("GoBoard defaults to 19x19, handles captures, suicide rejection, simple ko, and snapshot round-trip", () => {
  const b = new GoBoard();
  assert.equal(b.boardSize, 19);
  assert.equal(b.numCells, 361);
  assert.equal(b.komi, 7.5);
  assert.equal(b.passAction, 361);

  // Clean capture & suicide test on 9x9
  const g = new GoBoard(9, 7.5);
  assert.equal(g.play(gtpToAction("A1", 9)), true); // B
  assert.equal(g.play(gtpToAction("B1", 9)), true); // W
  assert.equal(g.play(gtpToAction("E5", 9)), true); // B
  assert.equal(g.play(gtpToAction("A2", 9)), true); // W captures B@A1
  assert.equal(g.grid[gtpToAction("A1", 9)], 0);
  assert.equal(g.capturedByWhite, 1);
  // Suicide at A1 is illegal for Black
  assert.equal(g.isLegal(gtpToAction("A1", 9)), false);

  // Simple ko test on 5x5
  const ko = new GoBoard(5, 2.5);
  ko.grid[0 * 5 + 2] = WHITE;
  ko.grid[2 * 5 + 2] = WHITE;
  ko.grid[1 * 5 + 3] = WHITE;
  ko.grid[0 * 5 + 1] = BLACK;
  ko.grid[2 * 5 + 1] = BLACK;
  ko.grid[1 * 5 + 0] = BLACK;
  ko.grid[1 * 5 + 2] = BLACK; // single stone in atari at B2 (1,1)
  ko.toPlay = WHITE;
  assert.equal(ko.play(1 * 5 + 1), true); // W captures B@C2 -> simple ko at C2 (1,2)
  assert.equal(ko.simpleKo, 1 * 5 + 2);
  assert.equal(ko.isLegal(1 * 5 + 2), false);

  // Snapshot round-trip preserves 64-bit Zobrist hash & legal mask
  const snap = ko.toSnapshot();
  const restored = GoBoard.fromSnapshot(snap);
  assert.equal(hashToHex(restored.boardHash), hashToHex(ko.boardHash));
  assert.deepEqual(Array.from(restored.getLegalMask()), Array.from(ko.getLegalMask()));
});

test("GTP coordinates round-trip cleanly on 19x19 (skipping I) and SGF uses web-go:katago", () => {
  assert.equal(actionToGtp(0, 19), "A1");
  assert.equal(actionToGtp(18, 19), "T1");
  assert.equal(actionToGtp(18 * 19, 19), "A19");
  assert.equal(actionToGtp(19 * 19 - 1, 19), "T19");
  assert.equal(actionToGtp(361, 19), "pass");
  assert.equal(gtpToAction("Q16", 19), 15 * 19 + 15);
  assert.equal(gtpToAction("D4", 19), 3 * 19 + 3);
  assert.equal(gtpToAction("T19", 19), 360);
  assert.equal(gtpToAction("I10", 19), null);
  assert.equal(gtpToAction("pass", 19), 361);

  const b = new GoBoard(19, 7.5);
  b.play(gtpToAction("Q16", 19));
  b.play(gtpToAction("D4", 19));
  const sgf = exportSgf(b, { blackName: "Human", whiteName: "KataGo b10c128", result: "B+R" });
  assert.ok(sgf.includes("AP[web-go:katago]"));
  assert.ok(sgf.includes("SZ[19]"));
  assert.ok(sgf.includes("KM[7.5]"));
  assert.ok(sgf.includes("RE[B+R]"));
  assert.ok(sgf.includes(";B[pd]"));
  assert.ok(sgf.includes(";W[dp]"));
});

test("Positional superko bans repeating an earlier board state even without simple ko", () => {
  const b = new GoBoard(5, 2.5);
  // Seed an earlier hash matching a capture-resulting state (no simple ko)
  const target = gtpToAction("C3", 5);
  const b2 = b.clone();
  b2.play(target);
  // Insert b2's hash into b.hashSet while simpleKo stays -1
  b.hashSet.add(b2.boardHash);
  assert.equal(b.simpleKo, -1);
  assert.equal(b.isSuperKoBanned(target), true);
  assert.equal(b.isLegal(target), false);
});

test("KataGo fillRowV7 encoder works on 19x19 and 9x9 with history, ko, ladders, and komi parity", () => {
  const b = new GoBoard(19, 7.5);
  b.play(gtpToAction("Q16", 19)); // B
  b.play(gtpToAction("D4", 19));  // W
  b.play(361);                    // B pass -> W to play

  const { binInputs, globalInputs } = encodeKataGoFeatures(b);
  const nc = 19 * 19;
  assert.equal(binInputs.length, KATAGO_SPATIAL_PLANES * nc);
  assert.equal(globalInputs.length, KATAGO_GLOBAL_FEATURES);

  // Plane 0 all ones
  assert.equal(binInputs[0], 1.0);
  assert.equal(binInputs[nc - 1], 1.0);
  // W stone at D4 (r=3, c=3 -> y=19-1-3=15, x=3)
  const kpD4 = 15 * 19 + 3;
  // B stone at Q16 (r=15, c=15 -> y=19-1-15=3, x=15)
  const kpQ16 = 3 * 19 + 15;
  assert.equal(binInputs[1 * nc + kpD4], 1.0);
  assert.equal(binInputs[2 * nc + kpQ16], 1.0);
  // Alternating history: -1=pass (global[0]), -2=D4 (plane 10), -3=Q16 (plane 11)
  assert.equal(globalInputs[0], 1.0);
  assert.equal(globalInputs[14], 1.0);
  assert.equal(binInputs[10 * nc + kpD4], 1.0);
  assert.equal(binInputs[11 * nc + kpQ16], 1.0);
  // selfKomi for White = +7.5
  assert.ok(Math.abs(globalInputs[5] - 7.5 / 20.0) < 1e-6);
  assert.equal(globalInputs[6], 1.0);
  assert.equal(globalInputs[7], 0.5);
  assert.ok(Math.abs(computeKomiParityWave(7.5, 19) - 0.5) < 1e-6);
  assert.ok(Math.abs(computeKomiParityWave(-7.5, 19) - -0.5) < 1e-6);
  assert.ok(Math.abs(globalInputs[18] - 0.5) < 1e-6);

  // Edge ladder check on 9x9
  const grid = new Int8Array(81);
  grid[0 * 9 + 1] = BLACK;
  grid[1 * 9 + 1] = WHITE; // B has 2 libs (0,0) and (0,2)
  const lad = analyzeLadders(grid, 9, WHITE);
  assert.equal(lad.ladderStones[0 * 9 + 1], 1);
  assert.equal(lad.workingMoves[0 * 9 + 2], 1);
});

test("detectKataGoSchema and dual decoders handle gobanlens and 6-head kaya outputs", () => {
  assert.equal(detectKataGoSchema(["bin_inputs", "global_inputs"], ["policy_board", "ownership"]), "gobanlens");
  assert.equal(detectKataGoSchema(["bin_input", "global_input"], ["policy", "value", "miscvalue", "ownership"]), "kaya");
  assert.throws(() => detectKataGoSchema(["features"], ["policy_logits"]), /Unsupported KataGo ONNX schema/);

  // gobanlens decoder
  const n = 5;
  const nc = n * n;
  const pb = new Float32Array(nc);
  pb[0 * n + 2] = 9.5; // y=0,x=2 -> r=4,c=2 (C5)
  const own = new Float32Array(nc);
  own[0 * n + 2] = 0.88;
  const glOut = decodeKataGoOutputs(
    {
      policy_board: pb,
      policy_pass: new Float32Array([-2.0]),
      value_logits: new Float32Array([3.0, 0.0, -5.0]),
      score_raw: new Float32Array([0.25, 0.1, 0.35, 0.5]),
      ownership: own,
    },
    n,
    0
  );
  assert.equal(glOut.policyLogits[4 * n + 2], 9.5);
  assert.equal(glOut.policyLogits[nc], -2.0);
  assert.ok(glOut.ownership[4 * n + 2] > 0.87);
  assert.ok(glOut.winrate > 0.9);
  assert.ok(Math.abs(glOut.scoreLead - 7.0) < 1e-5);

  // kaya decoder with B=2, 6 policy heads ([2, 6, 26]), value [2, 3], miscvalue [2, 10], ownership [2, 1, 5, 5] (pre-tanh!)
  const B = 2;
  const numHeads = 6;
  const numMoves = nc + 1;
  const policyData = new Float32Array(B * numHeads * numMoves);
  const valueData = new Float32Array(B * 3);
  const miscData = new Float32Array(B * 10);
  const ownRaw = new Float32Array(B * nc);

  // Batch 0: head 0 peak at y=0, x=4 -> r=4, c=4 (E5 = 24), pass=-1.5
  policyData[0 * numMoves + (0 * n + 4)] = 8.2;
  policyData[0 * numMoves + nc] = -1.5;
  // Noise in head 1 must be ignored
  policyData[1 * numMoves + 0] = 999.0;
  valueData.set([2.5, -0.5, -4.0], 0);
  miscData[2] = -0.25; // lead = -5.0
  ownRaw[0 * n + 4] = 2.0; // pre-tanh -> tanh(2.0) ≈ 0.9640

  // Batch 1: head 0 peak at y=4, x=0 -> r=0, c=0 (A1 = 0), pass=1.25
  const b1PolBase = 1 * numHeads * numMoves;
  policyData[b1PolBase + (4 * n + 0)] = 6.75;
  policyData[b1PolBase + nc] = 1.25;
  valueData.set([-3.0, 2.0, -5.0], 3);
  miscData[10 + 2] = 0.4; // lead = +8.0
  ownRaw[nc + (4 * n + 0)] = -1.0; // pre-tanh -> tanh(-1.0) ≈ -0.7616

  const kayaTensors = {
    policy: { data: policyData, dims: [B, numHeads, numMoves] },
    value: { data: valueData, dims: [B, 3] },
    miscvalue: { data: miscData, dims: [B, 10] },
    ownership: { data: ownRaw, dims: [B, 1, n, n] },
  };

  const k0 = decodeKayaKataGoOutputs(kayaTensors, n, 0);
  assert.ok(Math.abs(k0.policyLogits[4 * n + 4] - 8.2) < 1e-5);
  assert.equal(k0.policyLogits[0], 0.0);
  assert.equal(k0.policyLogits[nc], -1.5);
  assert.ok(k0.winrate > 0.9);
  assert.ok(Math.abs(k0.scoreLead - -5.0) < 1e-5);
  assert.ok(Math.abs(k0.ownership[4 * n + 4] - Math.tanh(2.0)) < 1e-5);

  const k1 = decodeKataGoModelOutputs("kaya", kayaTensors, n, 1);
  assert.equal(k1.policyLogits[0], 6.75);
  assert.equal(k1.policyLogits[nc], 1.25);
  assert.ok(k1.winrate < 0.05);
  assert.ok(Math.abs(k1.scoreLead - 8.0) < 1e-5);
  assert.ok(Math.abs(k1.ownership[0] - Math.tanh(-1.0)) < 1e-5);
});

test("runBatchedPuctMcts respects sign flips, raw-policy mode, and abort signal", async () => {
  const b = new GoBoard(5, 2.5);
  const targetMove = 2 * 5 + 2;

  const fakeEval = async (boards) =>
    boards.map((bd) => {
      const logits = new Float32Array(26);
      logits[targetMove] = bd.moveCount === 0 ? 5.0 : 0.0;
      const own = new Float32Array(25).fill(0.4);
      const hasC3 = bd.grid[targetMove] === BLACK;
      const val = hasC3 ? (bd.toPlay === BLACK ? 0.9 : -0.9) : 0.0;
      return { policyLogits: logits, value: val, scoreLead: 2.0, ownership: own };
    });

  const rawRes = await runBatchedPuctMcts(b, fakeEval, { numSims: 1 });
  assert.equal(rawRes.action, targetMove);
  assert.equal(rawRes.simsCompleted, 1);
  assert.equal(rawRes.topMoves[0].action, targetMove);
  assert.ok(rawRes.blackOwnership[0] > 0.39);

  const searchRes = await runBatchedPuctMcts(b, fakeEval, { numSims: 24, batchSize: 4 });
  assert.equal(searchRes.action, targetMove);
  assert.ok(searchRes.blackWinrate > 0.75);
  assert.ok(searchRes.simsCompleted >= 24);

  const aborted = await runBatchedPuctMcts(b, fakeEval, { numSims: 24, shouldAbort: () => true });
  assert.equal(aborted, null);
});

test("GameController defaults to 19x19/7.5 and handles H-vs-A undo, AI-vs-AI scoring, and resign", async () => {
  const reg = new PlayerRegistry();
  reg.register(humanPlayerDescriptor);
  reg.register({
    id: "det-katago",
    name: "Deterministic KataGo",
    shortName: "DetKata",
    supportedBoardSizes: [19, 13, 9, 7],
    settingsSchema: [],
    create: () => ({
      async init() {},
      async chooseMove(snap, { signal }) {
        const bd = GoBoard.fromSnapshot(snap);
        await new Promise((r) => setTimeout(r, 10));
        if (signal?.aborted) return null;
        const action = bd.moveCount >= 3 ? bd.passAction : gtpToAction(bd.moveCount === 1 ? "D4" : "Q16", bd.boardSize);
        return {
          action: bd.isLegal(action) ? action : bd.passAction,
          analysis: {
            blackWinrate: 0.46,
            blackScoreLead: -1.1,
            topMoves: [{ action: bd.passAction, coord: "pass", visits: 4, prior: 0.2, blackWinrate: 0.46 }],
            simsCompleted: 4,
          },
        };
      },
      async dispose() {},
    }),
  });

  const ctrl = new GameController(reg);
  assert.equal(ctrl.board.boardSize, 19);
  assert.equal(ctrl.board.komi, 7.5);

  await ctrl.newGame({
    boardSize: 19,
    komi: 7.5,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "det-katago", config: {} },
  });
  assert.equal(ctrl.getState().isHumanTurn, true);
  assert.equal(ctrl.playHumanMove(gtpToAction("Q16", 19)), true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ctrl.getState().snapshot.moveCount, 2);

  ctrl.undo();
  assert.equal(ctrl.getState().snapshot.moveCount, 0);
  assert.equal(ctrl.getState().isHumanTurn, true);

  // Resign during AI turn must still resign the human color (Black)
  ctrl.playHumanMove(gtpToAction("Q16", 19));
  await new Promise((r) => setTimeout(r, 2));
  ctrl.resignCurrent();
  const rs = ctrl.getState();
  assert.equal(rs.status, "gameover");
  assert.equal(rs.resignedBy, BLACK);
  assert.equal(rs.resultInfo.winner, WHITE);
  assert.equal(rs.resultInfo.headline, "White Wins by Resignation");

  // AI-vs-AI scored ending on 9x9
  await ctrl.newGame({
    boardSize: 9,
    komi: 7.5,
    blackSpec: { id: "det-katago", config: {} },
    whiteSpec: { id: "det-katago", config: {} },
    autoStart: false,
  });
  for (let i = 0; i < 6 && ctrl.getState().status !== "gameover"; i++) {
    await ctrl.stepOnce();
  }
  assert.equal(ctrl.getState().status, "gameover");
  assert.ok(ctrl.getState().resultInfo.headline.includes("Wins"));
  assert.ok(ctrl.exportSgf().includes("AP[web-go:katago]"));
  await ctrl.dispose();
});

test("UI modules stay strictly decoupled from ONNX Runtime, MCTS, feature encoders, and workers", () => {
  const uiDir = path.join(ROOT, "ui");
  const files = fs.readdirSync(uiDir).filter((f) => f.endsWith(".js"));
  assert.ok(files.length >= 3);
  const forbidden = [
    /onnxruntime/,
    /mcts\.js/,
    /katago_features\.js/,
    /azgo_features\.js/,
    /workers\//,
    /worker_client\.js/,
  ];
  for (const fn of files) {
    const src = fs.readFileSync(path.join(uiDir, fn), "utf-8");
    for (const pat of forbidden) {
      assert.equal(pat.test(src), false, `ui/${fn} must not reference ${pat}`);
    }
  }
});

test("11x11 GoBoard GTP coordinates, captures, simple ko, and SGF export work cleanly", () => {
  assert.equal(actionToGtp(0, 11), "A1");
  assert.equal(actionToGtp(5 * 11 + 5, 11), "F6");
  assert.equal(actionToGtp(10 * 11 + 10, 11), "L11");
  assert.equal(actionToGtp(121, 11), "pass");
  assert.equal(gtpToAction("I6", 11), null);
  assert.equal(gtpToAction("L11", 11), 120);

  const b = new GoBoard(11, 7.5);
  assert.equal(b.numCells, 121);
  // Corner simple ko on 11x11: B(0,1) W(0,2) B(1,0) W(1,3) B(2,1) W(2,2) B(1,2) W(1,1)
  for (const [r, c] of [[0, 1], [0, 2], [1, 0], [1, 3], [2, 1], [2, 2], [1, 2], [1, 1]]) {
    assert.equal(b.play(r * 11 + c), true);
  }
  assert.equal(b.capturedByWhite, 1);
  assert.equal(b.simpleKo, 1 * 11 + 2);
  assert.equal(b.isLegal(1 * 11 + 2), false);

  const sgf = exportSgf(b, { blackName: "Human", whiteName: "Mini-AZGo 11×11" });
  assert.ok(sgf.includes("SZ[11]"));
  assert.ok(sgf.includes("KM[7.5]"));
});

test("encodeAzgoFeatures covers all 23 planes accurately and stays 17-plane compatible", () => {
  const b = new GoBoard(11, 7.5);
  const nc = 121;
  // Build a simple ko plus a 2-liberty group and a 3+-liberty stone
  const seq = [
    [0, 1], [0, 2],
    [1, 0], [1, 3],
    [2, 1], [2, 2],
    [1, 2], [1, 1], // W captures B@(1,2) -> simpleKo = (1,2) = 13, B to play
  ];
  for (const [r, c] of seq) {
    assert.equal(b.play(r * 11 + c), true);
  }
  const f = encodeAzgoFeatures(b);
  assert.equal(AZGO_FEATURE_PLANES, 23);
  assert.equal(f.length, AZGO_FEATURE_PLANES * nc);
  // 17-plane backward compatibility
  const f17 = encodeAzgoFeatures(b, 17);
  assert.equal(f17.length, 17 * nc);
  assert.deepEqual(f17, f.subarray(0, 17 * nc));

  // Plane 0: self (BLACK), Plane 1: opp (WHITE), Plane 2: empty
  assert.equal(f[0 * nc + (0 * 11 + 1)], 1.0);
  assert.equal(f[1 * nc + (1 * 11 + 1)], 1.0);
  assert.equal(f[2 * nc + (1 * 11 + 2)], 1.0);

  // Liberty buckets:
  // W@(1,1) has 1 lib -> (1,2) -> opp 1 lib (plane 6)
  assert.equal(f[6 * nc + (1 * 11 + 1)], 1.0);
  // B@(0,1) has 1 lib (0,0) -> self 1 lib (plane 3)
  assert.equal(f[3 * nc + (0 * 11 + 1)], 1.0);
  // B@(1,0) has 2 libs (0,0) and (2,0) -> self 2 libs (plane 4)
  assert.equal(f[4 * nc + (1 * 11 + 0)], 1.0);
  // W@(0,2) has 2 libs (0,3) and (1,2) -> opp 2 libs (plane 7)
  assert.equal(f[7 * nc + (0 * 11 + 2)], 1.0);
  // W@(1,3) has 4 libs (0,3), (1,4), (2,3), and vacated ko point (1,2) -> opp 3+ (8), NOT strictly 3 (18)
  assert.equal(f[8 * nc + (1 * 11 + 3)], 1.0);
  assert.equal(f[18 * nc + (1 * 11 + 3)], 0.0);

  // Play a B stone with 4 libs on a separate position check
  const b3 = b.clone();
  assert.equal(b3.play(5 * 11 + 5), true); // B center (4 libs)
  assert.equal(b3.play(121), true); // W pass -> B to play
  const f3 = encodeAzgoFeatures(b3);
  assert.equal(f3[5 * nc + (5 * 11 + 5)], 1.0); // self 3+ libs
  assert.equal(f3[17 * nc + (5 * 11 + 5)], 0.0); // NOT strictly 3 libs
  // Plane 14: previous move was PASS
  assert.equal(f3[14 * nc], 1.0);
  assert.equal(f3[14 * nc + nc - 1], 1.0);
  // Plane 10..13: last 4 on-board moves preserved across pass
  assert.equal(f3[10 * nc + (5 * 11 + 5)], 1.0);
  assert.equal(f3[11 * nc + (1 * 11 + 1)], 1.0);
  assert.equal(f3[12 * nc + (1 * 11 + 2)], 1.0);
  assert.equal(f3[13 * nc + (2 * 11 + 2)], 1.0);

  // Plane 9: simple ko at (1,2)
  assert.equal(f[9 * nc + (1 * 11 + 2)], 1.0);
  // Plane 14: no pass on b
  assert.equal(f[14 * nc], 0.0);
  // Plane 15: BLACK to play on b
  assert.equal(f[15 * nc], 1.0);
  // Plane 16: legal mask forbids ko point (1,2) and occupied (1,1), allows (5,5)
  assert.equal(f[16 * nc + (1 * 11 + 2)], 0.0);
  assert.equal(f[16 * nc + (1 * 11 + 1)], 0.0);
  assert.equal(f[16 * nc + (5 * 11 + 5)], 1.0);

  // Planes 17 & 18: strictly 3-lib edge stones vs 4-lib center stones
  const bLib = new GoBoard(11, 7.5);
  assert.equal(bLib.play(0 * 11 + 1), true); // B edge (3 libs)
  assert.equal(bLib.play(2 * 11 + 2), true); // W center (4 libs)
  assert.equal(bLib.play(5 * 11 + 5), true); // B center (4 libs)
  assert.equal(bLib.play(10 * 11 + 5), true); // W edge (3 libs)
  const fLib = encodeAzgoFeatures(bLib); // B to play
  assert.equal(fLib[17 * nc + (0 * 11 + 1)], 1.0);
  assert.equal(fLib[17 * nc + (5 * 11 + 5)], 0.0);
  assert.equal(fLib[18 * nc + (10 * 11 + 5)], 1.0);
  assert.equal(fLib[18 * nc + (2 * 11 + 2)], 0.0);

  // Planes 19 & 20: working diagonal ladder on 11x11 (W@(5,5), B@(4,5),(5,4),(4,6); B@(6,5) captures)
  const bLad = new GoBoard(11, 7.5);
  assert.equal(bLad.play(4 * 11 + 5), true); // B
  assert.equal(bLad.play(5 * 11 + 5), true); // W
  assert.equal(bLad.play(5 * 11 + 4), true); // B
  assert.equal(bLad.play(121), true); // W pass
  assert.equal(bLad.play(4 * 11 + 6), true); // B
  assert.equal(bLad.play(121), true); // W pass -> B to play
  const fLad = encodeAzgoFeatures(bLad);
  assert.equal(fLad[19 * nc + (5 * 11 + 5)], 1.0);
  assert.equal(fLad[20 * nc + (6 * 11 + 5)], 1.0);
  assert.equal(fLad[20 * nc + (5 * 11 + 6)], 0.0);

  // Planes 21 & 22: Tromp-Taylor area matching computeScoreAndOwnership()
  const bTt = new GoBoard(5, 0.5);
  const nc5 = 25;
  for (let c = 0; c < 5; c++) {
    assert.equal(bTt.play(1 * 5 + c), true); // B row 1
    assert.equal(bTt.play(3 * 5 + c), true); // W row 3
  }
  const fTt = encodeAzgoFeatures(bTt); // B to play
  const { ownership } = bTt.computeScoreAndOwnership();
  for (let i = 0; i < nc5; i++) {
    assert.equal(fTt[21 * nc5 + i], ownership[i] === 1 ? 1.0 : 0.0);
    assert.equal(fTt[22 * nc5 + i], ownership[i] === -1 ? 1.0 : 0.0);
  }
});

test("isAzgoSchema and decodeAzgoOutputs handle batched 11x11 tensors with no Y-flip", () => {
  assert.equal(isAzgoSchema(["features"], ["policy_logits", "value", "ownership", "score"]), true);
  assert.equal(isAzgoSchema(["features"], ["policy_logits", "value"]), true);
  assert.equal(isAzgoSchema(["bin_inputs", "global_inputs"], ["policy_board", "ownership"]), false);

  const n = 11;
  const nc = 121;
  const numActions = nc + 1;
  const B = 2;
  const pol = new Float32Array(B * numActions);
  const val = new Float32Array([0.6, -0.4]);
  const own = new Float32Array(B * nc);
  const scr = new Float32Array([0.05, -0.1]);

  // Batch 0: bottom-left A1 (0) and pass (121)
  pol[0] = 4.25;
  pol[nc] = -1.75;
  own[0] = 0.77;
  // Batch 1: top-right L11 (120)
  pol[numActions + 120] = 6.5;
  own[nc + 120] = -0.55;

  const d0 = decodeAzgoOutputs({ policy_logits: pol, value: val, ownership: own, score: scr }, n, 0);
  assert.equal(d0.policyLogits[0], 4.25);
  assert.equal(d0.policyLogits[nc], -1.75);
  assert.ok(Math.abs(d0.value - 0.6) < 1e-6);
  assert.ok(Math.abs(d0.winrate - 0.8) < 1e-6);
  assert.ok(Math.abs(d0.scoreLead - 0.05 * 121) < 1e-5);
  assert.ok(Math.abs(d0.ownership[0] - 0.77) < 1e-6);

  const d1 = decodeAzgoOutputs({ policy_logits: pol, value: val, ownership: own, score: scr }, n, 1);
  assert.equal(d1.policyLogits[120], 6.5);
  assert.ok(Math.abs(d1.value - -0.4) < 1e-6);
  assert.ok(Math.abs(d1.winrate - 0.3) < 1e-6);
  assert.ok(Math.abs(d1.scoreLead - -0.1 * 121) < 1e-5);
  assert.ok(Math.abs(d1.ownership[120] - -0.55) < 1e-6);
});

test("createDefaultRegistry registers Mini-AZGo strictly on 11x11 and enables 11x11 for Human & KataGo", () => {
  const reg = createDefaultRegistry(() => null);
  assert.equal(reg.isSupported("mini-azgo-11x11-small", 11), true);
  assert.equal(reg.isSupported("mini-azgo-11x11-small", 19), false);
  assert.equal(reg.isSupported("mini-azgo-11x11-small", 9), false);
  for (const id of ["human", "katago-b10c128", "katago-b12c192", "katago-b28c512nbt", "katago-custom"]) {
    assert.equal(reg.isSupported(id, 11), true, `${id} should support 11x11`);
  }
});

test("Dead-stone scoring removes whole dead chains and turns surrounded area into enclosing territory", () => {
  const b = new GoBoard(5, 2.5);
  // Black forms a solid wall across row 2 (A3..E3) enclosing rows 0..1;
  // White has a connected 2-stone dead chain at B1,C1 inside Black's territory.
  for (let c = 0; c < 5; c++) b.grid[2 * 5 + c] = BLACK;
  b.grid[0 * 5 + 1] = WHITE;
  b.grid[0 * 5 + 2] = WHITE;
  // White owns row 4 with a live wall on row 3
  for (let c = 0; c < 5; c++) b.grid[3 * 5 + c] = WHITE;

  const chain = b.getGroupStones(0 * 5 + 1).sort((x, y) => x - y);
  assert.deepEqual(chain, [1, 2]);
  assert.deepEqual(b.getGroupStones(0 * 5 + 0), []);

  // Naive Tromp-Taylor counts rows 0..1 empty cells as neutral (0 points for Black!)
  const naive = b.computeScoreAndOwnership();
  assert.equal(naive.blackScore, 5); // only the 5 wall stones
  assert.equal(naive.whiteScore, 12 + 2.5); // 5 wall + 5 empty row 4 + 2 dead stones + komi

  // Ownership map strongly marks rows 0..1 (including dead W@B1,C1) as Black (+0.9) and rows 3..4 as White (-0.9)
  const blackOwn = new Float32Array(25);
  for (let r = 0; r <= 2; r++) {
    for (let c = 0; c < 5; c++) blackOwn[r * 5 + c] = 0.9;
  }
  for (let r = 3; r <= 4; r++) {
    for (let c = 0; c < 5; c++) blackOwn[r * 5 + c] = -0.9;
  }
  // Neutral/seki stone stays alive
  b.grid[4 * 5 + 0] = BLACK;
  blackOwn[4 * 5 + 0] = 0.1;

  const dead = detectDeadStonesFromOwnership(b, blackOwn, 0.5);
  assert.equal(dead.has(1), true);
  assert.equal(dead.has(2), true);
  assert.equal(dead.has(4 * 5 + 0), false, "Near-neutral stone must stay alive");

  // Clean up neutral stone for exact area verification
  b.grid[4 * 5 + 0] = 0;
  const adjusted = b.computeScoreAndOwnership(dead);
  assert.equal(adjusted.deadWhiteCount, 2);
  assert.equal(adjusted.deadBlackCount, 0);
  assert.equal(adjusted.blackScore, 15); // entire rows 0..2
  assert.equal(adjusted.whiteScore, 10 + 2.5); // rows 3..4 + komi
  assert.equal(adjusted.winner, BLACK);
});

test("runBatchedPuctMcts agrees to PASS when opponent passed with dead stones favoring root", async () => {
  const b = new GoBoard(5, 2.5);
  for (let c = 0; c < 5; c++) b.grid[2 * 5 + c] = BLACK;
  for (let c = 0; c < 5; c++) b.grid[3 * 5 + c] = WHITE;
  b.grid[0 * 5 + 1] = WHITE; // dead white stone inside Black's area
  b.toPlay = BLACK;
  b.consecutivePasses = 1; // White already passed; naive scoring says Black loses (5 vs 13.5), dead-stone says Black wins (15 vs 12.5)!

  const fakeEval = async (boards) =>
    boards.map((bd) => {
      const logits = new Float32Array(26).fill(-10);
      logits[bd.passAction] = 8.0;
      logits[0] = 2.0; // slight alternative
      const own = new Float32Array(25);
      // Black to play: +0.95 for rows 0..2 (including dead W@B1), -0.95 for rows 3..4
      const sign = bd.toPlay === BLACK ? 1 : -1;
      for (let r = 0; r <= 2; r++) {
        for (let c = 0; c < 5; c++) own[r * 5 + c] = 0.95 * sign;
      }
      for (let r = 3; r <= 4; r++) {
        for (let c = 0; c < 5; c++) own[r * 5 + c] = -0.95 * sign;
      }
      return { policyLogits: logits, value: 0.4 * sign, scoreLead: 2.5 * sign, ownership: own };
    });

  const res = await runBatchedPuctMcts(b, fakeEval, { numSims: 20, batchSize: 4 });
  assert.equal(res.action, b.passAction, "Dead-stone-aware MCTS should agree to PASS");
  assert.ok(res.blackWinrate > 0.7, `Expected winning Black evaluation on PASS, got ${res.blackWinrate}`);
});

test("GameController interactive scoring lifecycle handles double-pass, group toggle, Score Now, and resume", async () => {
  const reg = new PlayerRegistry();
  reg.register(humanPlayerDescriptor);

  const mockEvaluator = async (snap) => {
    const own = new Float32Array(snap.boardSize * snap.boardSize).fill(0.0);
    // Mark stone at B1 (1) as strongly Black-owned (dead White stone)
    own[1] = 0.92;
    return { blackWinrate: 0.8, blackScoreLead: 4.5, blackOwnership: own, estimatorName: "MockKata" };
  };

  const ctrl = new GameController(reg, { positionEvaluator: mockEvaluator });
  await ctrl.newGame({
    boardSize: 5,
    komi: 2.5,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "human", config: {} },
  });
  const waitForHuman = async (expectedMoveCount) => {
    for (let i = 0; i < 100; i++) {
      const st = ctrl.getState();
      const pl = ctrl.players[ctrl.board.toPlay];
      if (
        st.isHumanTurn &&
        (expectedMoveCount === undefined || st.snapshot.moveCount === expectedMoveCount) &&
        pl &&
        pl._pendingResolve
      ) {
        return;
      }
      await new Promise((r) => setTimeout(r, 1));
    }
    throw new Error("Timed out waiting for HumanPlayer turn");
  };

  // Black encloses row 0..1 with row 2 wall; White puts dead stone at B1 (1)
  const plays = [10, 1, 11, 15, 12, 16, 13, 17, 14, 18, 24, 19];
  for (let i = 0; i < plays.length; i++) {
    await waitForHuman(i);
    assert.equal(ctrl.playHumanMove(plays[i]), true);
  }
  await waitForHuman(plays.length);

  // Mid-game Score Now preserves move history on resume
  const movesBefore = ctrl.getState().snapshot.moveCount;
  await ctrl.enterScoringPhase({ fromGameOver: false });
  assert.equal(ctrl.getState().status, "scoring");
  assert.deepEqual(ctrl.getState().deadStones, [1]);
  assert.equal(ctrl.getState().score.blackScore, 16);
  ctrl.resumeFromScoring();
  assert.equal(ctrl.getState().status, "playing");
  assert.equal(ctrl.getState().snapshot.moveCount, movesBefore);

  // Double-pass enters scoring phase automatically when human is playing
  await waitForHuman(movesBefore);
  assert.equal(ctrl.playHumanMove("pass"), true);
  await waitForHuman(movesBefore + 1);
  assert.equal(ctrl.playHumanMove("pass"), true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ctrl.getState().status, "scoring");
  assert.deepEqual(ctrl.getState().deadStones, [1]);
  assert.equal(ctrl.getState().score.blackScore, 16);

  // Toggle dead stone alive -> score drops; clearDeadStones -> 0 dead; toggle back -> restored
  ctrl.toggleDeadGroup(1);
  assert.equal(ctrl.getState().deadStones.length, 0);
  assert.equal(ctrl.getState().score.blackScore, 6); // 5 wall + B@(4,4)
  ctrl.toggleDeadGroup(1);
  assert.deepEqual(ctrl.getState().deadStones, [1]);
  ctrl.clearDeadStones();
  assert.equal(ctrl.getState().deadStones.length, 0);
  ctrl.toggleDeadGroup(1);

  // Accept score finalizes gameover with dead-stone-adjusted winner
  ctrl.acceptScore();
  const fin = ctrl.getState();
  assert.equal(fin.status, "gameover");
  assert.equal(fin.resultInfo.winner, BLACK);
  assert.equal(fin.resultInfo.deadStonesCount, 1);
  assert.ok(fin.resultInfo.summary.includes("1 dead stone removed"));

  await ctrl.dispose();
});

test("KataGoPlayer auto-resigns after 3 consecutive low-winrate moves and respects autoResign='off'", async () => {
  const origSearch = sharedAiWorker.search;
  try {
    let mockWr = 0.01;
    let mockLead = -15.0;
    sharedAiWorker.search = async () => ({
      action: 0,
      blackWinrate: mockWr,
      blackScoreLead: mockLead,
      topMoves: [],
      simsCompleted: 1,
      backend: "Mock",
    });

    const p = new KataGoPlayer({
      id: "katago-b10c128",
      name: "KataGo b10c128",
      shortName: "KataGo b10c128",
      defaultSims: 1,
    });
    p.modelKey = "mock-key";
    p.color = BLACK;
    p.config = { sims: 1, autoResign: "on" };

    // Below minMoves (20 on 9x9) -> never resigns
    const early = await p.chooseMove({ boardSize: 9, moveCount: 10 });
    assert.equal(early.action, 0);

    // 3 consecutive losing moves past minMoves -> resigns on 3rd
    assert.equal((await p.chooseMove({ boardSize: 9, moveCount: 22 })).action, 0);
    assert.equal((await p.chooseMove({ boardSize: 9, moveCount: 24 })).action, 0);
    const third = await p.chooseMove({ boardSize: 9, moveCount: 26 });
    assert.equal(third.action, "resign");

    // Undo resets streak (moveCount <= _lastMoveCount)
    assert.equal((await p.chooseMove({ boardSize: 9, moveCount: 22 })).action, 0);
    assert.equal((await p.chooseMove({ boardSize: 9, moveCount: 24 })).action, 0);
    assert.equal((await p.chooseMove({ boardSize: 9, moveCount: 26 })).action, "resign");

    // autoResign="off" plays on regardless
    p.config = { sims: 1, autoResign: "off" };
    for (let mc = 28; mc <= 36; mc += 2) {
      assert.equal((await p.chooseMove({ boardSize: 9, moveCount: mc })).action, 0);
    }
  } finally {
    sharedAiWorker.search = origSearch;
  }
});

test("maxHandicapForBoardSize and getHandicapPoints return standard star points across sizes", () => {
  assert.equal(maxHandicapForBoardSize(19), 9);
  assert.equal(maxHandicapForBoardSize(13), 9);
  assert.equal(maxHandicapForBoardSize(11), 9);
  assert.equal(maxHandicapForBoardSize(9), 5);
  assert.equal(maxHandicapForBoardSize(7), 4);
  assert.equal(maxHandicapForBoardSize(5), 0);

  assert.deepEqual(getHandicapPoints(19, 0), []);
  assert.deepEqual(getHandicapPoints(19, 1), []);
  assert.deepEqual(
    getHandicapPoints(19, 4).map((p) => actionToGtp(p, 19)),
    ["D4", "Q16", "Q4", "D16"]
  );
  assert.deepEqual(
    getHandicapPoints(19, 9).map((p) => actionToGtp(p, 19)),
    ["D4", "Q16", "Q4", "D16", "D10", "Q10", "K4", "K16", "K10"]
  );
  assert.deepEqual(
    getHandicapPoints(13, 5).map((p) => actionToGtp(p, 13)),
    ["D4", "K10", "K4", "D10", "G7"]
  );
  assert.deepEqual(
    getHandicapPoints(11, 9).map((p) => actionToGtp(p, 11)),
    ["C3", "J9", "J3", "C9", "C6", "J6", "F3", "F9", "F6"]
  );
  assert.deepEqual(
    getHandicapPoints(9, 9).map((p) => actionToGtp(p, 9)),
    ["C3", "G7", "G3", "C7", "E5"]
  );
  assert.deepEqual(
    getHandicapPoints(7, 9).map((p) => actionToGtp(p, 7)),
    ["C3", "E5", "E3", "C5"]
  );

  for (const [n, h] of [[19, 9], [13, 9], [11, 9], [9, 5], [7, 4]]) {
    const pts = getHandicapPoints(n, h);
    assert.equal(new Set(pts).size, pts.length, `Duplicate handicap points on ${n}x${n}`);
  }
});

test("GoBoard handicap init preserves Zobrist hash, snapshots, White-first turn, and SGF HA/AB", () => {
  const b = new GoBoard(19, 0.5, -1, 4);
  assert.equal(b.handicap, 4);
  assert.equal(b.handicapStones.length, 4);
  assert.equal(b.toPlay, WHITE);
  assert.equal(b.moveCount, 0);
  assert.equal(b.moveHistory.length, 0);

  const coords = ["D4", "Q16", "Q4", "D16"];
  for (const c of coords) {
    assert.equal(b.grid[gtpToAction(c, 19)], BLACK);
    assert.equal(b.isLegal(gtpToAction(c, 19)), false);
  }

  // Compare Zobrist hash against an equivalent board built with plays + passes
  const manual = new GoBoard(19, 0.5);
  for (let i = 0; i < coords.length; i++) {
    assert.equal(manual.play(gtpToAction(coords[i], 19)), true);
    if (i < coords.length - 1) assert.equal(manual.play(manual.passAction), true);
  }
  assert.equal(hashToHex(b.boardHash), hashToHex(manual.boardHash));
  assert.equal(b.hashSet.has(b.boardHash), true);

  const cloned = b.clone();
  assert.equal(cloned.handicap, 4);
  assert.deepEqual(cloned.handicapStones, b.handicapStones);
  assert.equal(hashToHex(cloned.boardHash), hashToHex(b.boardHash));

  const restored = GoBoard.fromSnapshot(b.toSnapshot());
  assert.equal(restored.handicap, 4);
  assert.deepEqual(restored.handicapStones, b.handicapStones);
  assert.equal(restored.toPlay, WHITE);
  assert.equal(hashToHex(restored.boardHash), hashToHex(b.boardHash));

  assert.equal(restored.play(gtpToAction("K10", 19)), true);
  const sgf = exportSgf(restored, { blackName: "Human", whiteName: "KataGo b10c128" });
  assert.ok(sgf.includes("KM[0.5]"), sgf);
  assert.ok(sgf.includes("HA[4]AB[dp][pd][pp][dd]"), sgf);
  assert.ok(sgf.includes(";W[jj]"), sgf);
});

test("encodeKataGoFeatures and encodeAzgoFeatures handle handicap openings cleanly", () => {
  // 19x19 H4 KataGo encoding (White to play, empty moveHistory)
  const b19 = new GoBoard(19, 0.5, -1, 4);
  const nc19 = 19 * 19;
  const { binInputs, globalInputs } = encodeKataGoFeatures(b19);
  assert.equal(binInputs.every(Number.isFinite), true);
  assert.equal(globalInputs.every(Number.isFinite), true);
  assert.ok(Math.abs(globalInputs[5] - 0.5 / 20.0) < 1e-6);
  // White has 0 stones (plane 1), Black handicap stones appear on opp plane (plane 2)
  let plaCount = 0;
  let oppCount = 0;
  for (let i = 0; i < nc19; i++) {
    plaCount += binInputs[1 * nc19 + i];
    oppCount += binInputs[2 * nc19 + i];
  }
  assert.equal(plaCount, 0);
  assert.equal(oppCount, 4);
  // Check D4 mapped top-down: r=3,c=3 -> y=15,x=3
  assert.equal(binInputs[2 * nc19 + (15 * 19 + 3)], 1.0);

  // 11x11 H4 Mini-AZGo encoding (White to play, empty moveHistory)
  const b11 = new GoBoard(11, 0.5, -1, 4);
  const nc11 = 11 * 11;
  const f = encodeAzgoFeatures(b11);
  assert.equal(f.length, AZGO_FEATURE_PLANES * nc11);
  assert.equal(f.every(Number.isFinite), true);
  assert.equal(f[15 * nc11], 0.0, "Plane 15 should be 0 for WHITE to play");
  let azSelf = 0;
  let azOpp = 0;
  for (let i = 0; i < nc11; i++) {
    azSelf += f[0 * nc11 + i];
    azOpp += f[1 * nc11 + i];
  }
  assert.equal(azSelf, 0);
  assert.equal(azOpp, 4);
  for (const hPos of b11.handicapStones) {
    assert.equal(f[1 * nc11 + hPos], 1.0);
    assert.equal(f[16 * nc11 + hPos], 0.0, "Occupied handicap point must be illegal");
  }
});

test("GameController handles Human(Black) vs AI(White) handicap start, undo, and SGF", async () => {
  const reg = new PlayerRegistry();
  reg.register(humanPlayerDescriptor);
  reg.register({
    id: "det-white-ai",
    name: "Det White AI",
    shortName: "DetAI",
    supportedBoardSizes: [19, 13, 11, 9, 7],
    settingsSchema: [],
    create: () => ({
      async init() {},
      async chooseMove(snap, { signal }) {
        const bd = GoBoard.fromSnapshot(snap);
        await new Promise((r) => setTimeout(r, 8));
        if (signal?.aborted) return null;
        const candidates = ["C6", "R14", "F3", "P17"];
        for (const c of candidates) {
          const a = gtpToAction(c, bd.boardSize);
          if (bd.isLegal(a)) return { action: a, analysis: { blackWinrate: 0.85, simsCompleted: 1 } };
        }
        return { action: bd.passAction, analysis: { blackWinrate: 0.85, simsCompleted: 1 } };
      },
      async dispose() {},
    }),
  });

  const ctrl = new GameController(reg);
  await ctrl.newGame({
    boardSize: 19,
    komi: 0.5,
    handicap: 4,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "det-white-ai", config: {} },
  });

  const waitForHumanTurn = async (expectedMoveCount) => {
    for (let i = 0; i < 100; i++) {
      const st = ctrl.getState();
      const pl = ctrl.players[ctrl.board.toPlay];
      if (st.isHumanTurn && st.snapshot.moveCount === expectedMoveCount && pl && pl._pendingResolve) {
        return st;
      }
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`Timed out waiting for human turn at moveCount=${expectedMoveCount}`);
  };

  // AI (White) must automatically play move 1
  const st1 = await waitForHumanTurn(1);
  assert.equal(st1.handicap, 4);
  assert.equal(st1.snapshot.toPlay, BLACK);
  assert.equal(st1.snapshot.moveHistory[0].color, WHITE);

  // Human (Black) plays move 2, AI (White) replies move 3
  assert.equal(ctrl.playHumanMove(gtpToAction("K10", 19)), true);
  const st3 = await waitForHumanTurn(3);
  assert.equal(st3.snapshot.moveHistory[1].color, BLACK);
  assert.equal(st3.snapshot.moveHistory[2].color, WHITE);

  // Undo pops 2 plies back to move 1 (Human Black to play)
  ctrl.undo();
  const stUndo = await waitForHumanTurn(1);
  assert.equal(stUndo.snapshot.moveCount, 1);
  assert.equal(stUndo.handicap, 4);
  assert.equal(stUndo.snapshot.toPlay, BLACK);

  const sgf = ctrl.exportSgf();
  assert.ok(sgf.includes("HA[4]AB[dp][pd][pp][dd]"), sgf);
  assert.ok(sgf.includes("KM[0.5]"), sgf);
  assert.ok(sgf.includes(";W["), sgf);

  await ctrl.dispose();
});

test("KataGoPlayer raises auto-resign minMoves when White gives a fixed handicap", async () => {
  const origSearch = sharedAiWorker.search;
  try {
    sharedAiWorker.search = async () => ({
      action: 0,
      blackWinrate: 0.99,
      blackScoreLead: 25.0,
      topMoves: [],
      simsCompleted: 1,
      backend: "Mock",
    });

    const p = new KataGoPlayer({
      id: "katago-b10c128",
      name: "KataGo b10c128",
      shortName: "KataGo b10c128",
      defaultSims: 1,
    });
    p.modelKey = "mock-key";
    p.color = WHITE;
    p.config = { sims: 1, autoResign: "on" };

    // On 19x19 with H4, White minMoves = 60 + 90 = 150 -> must not resign at move 65..69
    for (const mc of [65, 67, 69]) {
      assert.equal((await p.chooseMove({ boardSize: 19, moveCount: mc, handicap: 4 })).action, 0);
    }

    // Past move 150, 3 consecutive losing moves still resign
    assert.equal((await p.chooseMove({ boardSize: 19, moveCount: 151, handicap: 4 })).action, 0);
    assert.equal((await p.chooseMove({ boardSize: 19, moveCount: 153, handicap: 4 })).action, 0);
    assert.equal((await p.chooseMove({ boardSize: 19, moveCount: 155, handicap: 4 })).action, "resign");
  } finally {
    sharedAiWorker.search = origSearch;
  }
});

test("GameController handles rapid overlapping newGame calls without stale thinking events or overwrites", async () => {
  const reg = new PlayerRegistry();
  reg.register(humanPlayerDescriptor);
  const disposedTags = [];
  reg.register({
    id: "slow-init-ai",
    name: "Slow Init AI",
    shortName: "SlowAI",
    supportedBoardSizes: [19, 13, 11, 9, 7],
    settingsSchema: [],
    create: (cfg) => {
      const tag = cfg.tag || "unknown";
      return {
        tag,
        async init({ onStatus }) {
          onStatus?.({ phase: "initializing", message: `init-${tag}` });
          await new Promise((r) => setTimeout(r, cfg.delayMs ?? 30));
          onStatus?.({ phase: "initializing", message: `late-${tag}` });
        },
        async chooseMove(snap) {
          return { action: snap.boardSize * snap.boardSize };
        },
        async dispose() {
          disposedTags.push(tag);
        },
      };
    },
  });

  const ctrl = new GameController(reg);
  const emittedSizes = [];
  const thinkingMessages = [];
  ctrl.addEventListener("statechange", (ev) => emittedSizes.push(ev.detail.snapshot.boardSize));
  ctrl.addEventListener("thinking", (ev) => thinkingMessages.push(ev.detail.message));

  const g1 = ctrl.newGame({
    boardSize: 13,
    komi: 7.5,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "slow-init-ai", config: { tag: "first-13", delayMs: 45 } },
    autoStart: false,
  });
  // Switch to 9x9 immediately while 13x13 init is still pending
  await new Promise((r) => setTimeout(r, 5));
  const g2 = ctrl.newGame({
    boardSize: 9,
    komi: 7.5,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "slow-init-ai", config: { tag: "second-9", delayMs: 10 } },
    autoStart: false,
  });

  await Promise.all([g1, g2]);
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(ctrl.getState().snapshot.boardSize, 9);
  assert.equal(ctrl.players[WHITE]?.tag, "second-9");
  assert.ok(emittedSizes.includes(13), "First game should emit reset board immediately");
  assert.equal(emittedSizes[emittedSizes.length - 1], 9);
  assert.ok(disposedTags.includes("first-13"), "Superseded player must be disposed");
  assert.equal(thinkingMessages.includes("late-first-13"), false, "Stale thinking event must be suppressed");
  await ctrl.dispose();
});

test("GameController.setPlayer swaps active Human <-> AI live and guards rapid player switches", async () => {
  const reg = new PlayerRegistry();
  reg.register(humanPlayerDescriptor);
  const disposed = [];
  reg.register({
    id: "instant-ai",
    name: "Instant AI",
    shortName: "InstAI",
    supportedBoardSizes: [19, 13, 11, 9, 7],
    settingsSchema: [],
    create: (cfg) => ({
      tag: cfg.tag || "ai",
      config: { sims: cfg.sims ?? 4, autoResign: cfg.autoResign ?? "on" },
      async init() {
        if (cfg.delayMs) await new Promise((r) => setTimeout(r, cfg.delayMs));
      },
      async chooseMove(snap, { signal }) {
        const bd = GoBoard.fromSnapshot(snap);
        await new Promise((r) => setTimeout(r, cfg.moveDelayMs ?? 5));
        if (signal?.aborted) return null;
        return { action: gtpToAction(cfg.move || "E5", bd.boardSize) };
      },
      async dispose() {
        disposed.push(cfg.tag || "ai");
      },
    }),
  });

  const ctrl = new GameController(reg);
  await ctrl.newGame({
    boardSize: 9,
    komi: 7.5,
    blackSpec: { id: "human", config: {} },
    whiteSpec: { id: "human", config: {} },
  });
  assert.equal(ctrl.getState().isHumanTurn, true);

  // Replace waiting Human (Black) with AI -> AI must cancel Human wait and immediately play E5
  await ctrl.setPlayer(BLACK, { id: "instant-ai", config: { tag: "ai-black", move: "E5", sims: 4 } });
  for (let i = 0; i < 60 && ctrl.getState().snapshot.moveCount < 1; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(ctrl.getState().snapshot.moveCount, 1);
  assert.equal(ctrl.getState().snapshot.moveHistory[0].action, gtpToAction("E5", 9));

  // Replace active AI (White) with Human -> isHumanTurn becomes true immediately
  const slowWhite = ctrl.setPlayer(WHITE, {
    id: "instant-ai",
    config: { tag: "slow-w", delayMs: 40, move: "D4" },
  });
  await new Promise((r) => setTimeout(r, 5));
  const humanWhite = ctrl.setPlayer(WHITE, { id: "human", config: {} });
  await Promise.all([slowWhite, humanWhite]);

  assert.equal(ctrl.getState().playerSpecs[WHITE].id, "human");
  assert.equal(ctrl.getState().isHumanTurn, true);
  assert.ok(disposed.includes("slow-w"), "Superseded White AI must be disposed");

  // updatePlayerConfig mutates live player config without restarting game
  ctrl.updatePlayerConfig(BLACK, { sims: 32, autoResign: "off" });
  assert.equal(ctrl.getState().playerSpecs[BLACK].config.sims, 32);
  assert.equal(ctrl.players[BLACK].config.sims, 32);
  assert.equal(ctrl.players[BLACK].config.autoResign, "off");

  // setKomi updates board, all snapshots, and SGF without resetting moves
  ctrl.setKomi(5.5);
  assert.equal(ctrl.getState().snapshot.komi, 5.5);
  assert.equal(ctrl.getState().snapshots[0].komi, 5.5);
  assert.equal(ctrl.getState().snapshot.moveCount, 1);
  assert.ok(ctrl.exportSgf().includes("KM[5.5]"));

  await ctrl.dispose();
});
