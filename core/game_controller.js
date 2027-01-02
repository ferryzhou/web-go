/**
 * GameController: decoupled game loop and state machine.
 * Zero DOM, ONNX, MCTS, or Worker knowledge — interacts solely through the GoPlayer contract.
 */

import {
  BLACK,
  WHITE,
  GoBoard,
  actionToGtp,
  detectDeadStonesFromOwnership,
  exportSgf as boardExportSgf,
} from "./go_board.js";
import { normalizeAnalysis } from "./player_interface.js";

function formatFinalResult(board, resignedBy, deadStones = null) {
  if (resignedBy === BLACK) return "W+R";
  if (resignedBy === WHITE) return "B+R";
  const { winner, blackScore, whiteScore } = board.computeScoreAndOwnership(deadStones);
  if (winner === 0) return "0";
  const diff = Math.abs(blackScore - whiteScore);
  const diffStr = Number.isInteger(diff) ? String(diff) : diff.toFixed(1);
  return `${winner === BLACK ? "B" : "W"}+${diffStr}`;
}

function formatPoints(v) {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function buildResultInfo(board, resignedBy, blackName, whiteName, deadStones = null) {
  const score = board.computeScoreAndOwnership(deadStones);
  const deadBlackCount = score.deadBlackCount || 0;
  const deadWhiteCount = score.deadWhiteCount || 0;
  const deadStonesCount = deadBlackCount + deadWhiteCount;
  const shortCode = formatFinalResult(board, resignedBy, deadStones);
  let winner = 0;
  let loser = 0;
  let reason = "draw";
  let margin = 0;

  if (resignedBy === BLACK) {
    winner = WHITE;
    loser = BLACK;
    reason = "resign";
  } else if (resignedBy === WHITE) {
    winner = BLACK;
    loser = WHITE;
    reason = "resign";
  } else {
    winner = score.winner;
    loser = winner === BLACK ? WHITE : winner === WHITE ? BLACK : 0;
    reason = winner === 0 ? "draw" : "score";
    margin = Math.abs(score.blackScore - score.whiteScore);
  }

  const winnerColorName = winner === BLACK ? "Black" : winner === WHITE ? "White" : null;
  const loserColorName = loser === BLACK ? "Black" : loser === WHITE ? "White" : null;
  const winnerName = winner === BLACK ? blackName : winner === WHITE ? whiteName : null;
  const loserName = loser === BLACK ? blackName : loser === WHITE ? whiteName : null;
  const deadSuffix =
    deadStonesCount > 0
      ? ` · ${deadStonesCount} dead stone${deadStonesCount === 1 ? "" : "s"} removed`
      : "";

  let headline;
  let summary;
  if (reason === "resign") {
    headline = `${winnerColorName} Wins by Resignation`;
    summary = `${winnerColorName} (${winnerName}) won after ${loserColorName} (${loserName}) resigned`;
  } else if (reason === "score") {
    headline = `${winnerColorName} Wins by ${formatPoints(margin)} pts`;
    summary = `${winnerColorName} (${winnerName}) defeated ${loserColorName} (${loserName}) — ${score.blackScore.toFixed(1)} to ${score.whiteScore.toFixed(1)}${deadSuffix}`;
  } else {
    headline = "Draw (Jigo)";
    summary = `Black (${blackName}) tied White (${whiteName}) — ${score.blackScore.toFixed(1)} to ${score.whiteScore.toFixed(1)}${deadSuffix}`;
  }

  return {
    winner,
    loser,
    reason,
    margin,
    shortCode,
    blackScore: score.blackScore,
    whiteScore: score.whiteScore,
    deadBlackCount,
    deadWhiteCount,
    deadStonesCount,
    komi: board.komi,
    handicap: board.handicap || 0,
    blackName,
    whiteName,
    winnerColorName,
    loserColorName,
    winnerName,
    loserName,
    headline,
    summary,
  };
}

export class GameController extends EventTarget {
  constructor(registry, options = {}) {
    super();
    this.registry = registry;
    this.positionEvaluator = options.positionEvaluator || null;
    this.board = new GoBoard(19, 7.5);
    this.players = { [BLACK]: null, [WHITE]: null };
    this.playerSpecs = {
      [BLACK]: { id: "human", config: {} },
      [WHITE]: { id: "human", config: {} },
    };
    this.snapshots = [this.board.toSnapshot()];
    // analysisHistory[ply] holds the analysis produced BEFORE playing move ply (at ply 0 -> before move 1)
    this.analysisHistory = [null];
    this.status = "idle"; // idle | playing | paused | thinking | scoring | gameover
    this.resignedBy = null;
    this.lastResultText = "";
    this.resultInfo = null;
    this.deadStones = new Set();
    this.scoringMeta = null;
    this.lastThinking = null;
    this.lastError = null;
    this.activeAbort = null;
    this.turnToken = 0;
    this._playerTokens = { [BLACK]: 0, [WHITE]: 0 };
    this._loopRunning = false;
    this._disposed = false;
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _isHumanColor(color) {
    const desc = this.registry.get(this.playerSpecs[color]?.id);
    return Boolean(desc && desc.isHuman);
  }

  _playerDisplayName(color) {
    const desc = this.registry.get(this.playerSpecs[color]?.id);
    return desc?.shortName || desc?.name || (color === BLACK ? "Black" : "White");
  }

  _finalizeGame(resignedBy) {
    if (resignedBy !== null) {
      this.deadStones = new Set();
    }
    this.scoringMeta = null;
    this.resignedBy = resignedBy;
    this.status = "gameover";
    const info = buildResultInfo(
      this.board,
      resignedBy,
      this._playerDisplayName(BLACK),
      this._playerDisplayName(WHITE),
      resignedBy === null ? this.deadStones : null
    );
    this.resultInfo = info;
    this.lastResultText = info.shortCode;
    this._emit("gameover", {
      resignedBy,
      resultText: this.lastResultText,
      resultInfo: info,
      score: this.board.computeScoreAndOwnership(resignedBy === null ? this.deadStones : null),
    });
    this._emitState();
  }

  getState() {
    const board = this.board;
    const score = board.computeScoreAndOwnership(this.deadStones);
    const currentSpec = this.playerSpecs[board.toPlay];
    const currentDesc = this.registry.get(currentSpec?.id);
    return {
      snapshot: board.toSnapshot(),
      snapshots: this.snapshots,
      analysisHistory: this.analysisHistory,
      latestAnalysis: this.analysisHistory[this.analysisHistory.length - 1] || null,
      playerSpecs: {
        [BLACK]: { ...this.playerSpecs[BLACK], config: { ...(this.playerSpecs[BLACK].config || {}) } },
        [WHITE]: { ...this.playerSpecs[WHITE], config: { ...(this.playerSpecs[WHITE].config || {}) } },
      },
      status: this.status,
      resignedBy: this.resignedBy,
      resultText: this.lastResultText,
      resultInfo: this.status === "gameover" ? this.resultInfo : null,
      deadStones: Array.from(this.deadStones),
      scoringMeta: this.status === "scoring" && this.scoringMeta ? { ...this.scoringMeta } : null,
      handicap: board.handicap || 0,
      score,
      isHumanTurn:
        this.status === "playing" &&
        !board.gameOver &&
        this.resignedBy === null &&
        this._isHumanColor(board.toPlay),
      isAiVsAi: !this._isHumanColor(BLACK) && !this._isHumanColor(WHITE),
      activePlayerName: currentDesc ? currentDesc.name : "",
      thinking: this.lastThinking,
      error: this.lastError,
    };
  }

  _emitState() {
    this._emit("statechange", this.getState());
  }

  _cancelActiveTurn() {
    this.turnToken++;
    this._loopRunning = false;
    if (this.activeAbort) {
      try {
        this.activeAbort.abort();
      } catch {}
      this.activeAbort = null;
    }
    this.lastThinking = null;
  }

  async _createAndInitPlayer(color, spec, isStale = () => false) {
    const desc = this.registry.get(spec.id);
    if (!desc) throw new Error(`Unknown player id: ${spec.id}`);
    const player = desc.create(spec.config || {});
    await player.init({
      boardSize: this.board.boardSize,
      komi: this.board.komi,
      color,
      config: spec.config || {},
      onStatus: (statusInfo) => {
        if (this._disposed || isStale()) return;
        this.lastThinking = {
          color,
          playerName: desc.shortName || desc.name,
          ...statusInfo,
        };
        this._emit("thinking", this.lastThinking);
      },
    });
    return player;
  }

  async _disposePlayer(color) {
    const p = this.players[color];
    this.players[color] = null;
    if (p && typeof p.dispose === "function") {
      try {
        await p.dispose();
      } catch {}
    }
  }

  async newGame({ boardSize, komi, handicap = 0, blackSpec, whiteSpec, autoStart = true } = {}) {
    this._cancelActiveTurn();
    const token = ++this.turnToken;
    this._playerTokens[BLACK]++;
    this._playerTokens[WHITE]++;
    this.lastError = null;
    this.resignedBy = null;
    this.lastResultText = "";
    this.resultInfo = null;
    this.deadStones = new Set();
    this.scoringMeta = null;

    const n = boardSize ?? this.board.boardSize;
    const k = komi ?? this.board.komi;
    this.board = new GoBoard(n, k, -1, handicap ?? 0);
    this.snapshots = [this.board.toSnapshot()];
    this.analysisHistory = [null];

    const nextBlack = blackSpec || this.playerSpecs[BLACK];
    const nextWhite = whiteSpec || this.playerSpecs[WHITE];
    this.playerSpecs = {
      [BLACK]: { id: nextBlack.id, config: { ...(nextBlack.config || {}) } },
      [WHITE]: { id: nextWhite.id, config: { ...(nextWhite.config || {}) } },
    };

    this.status = "idle";
    this._emitState();

    await this._disposePlayer(BLACK);
    await this._disposePlayer(WHITE);
    if (token !== this.turnToken || this._disposed) return;

    const isStale = () => token !== this.turnToken;
    try {
      const [pb, pw] = await Promise.all([
        this._createAndInitPlayer(BLACK, this.playerSpecs[BLACK], isStale),
        this._createAndInitPlayer(WHITE, this.playerSpecs[WHITE], isStale),
      ]);
      if (token !== this.turnToken || this._disposed) {
        await pb.dispose?.();
        await pw.dispose?.();
        return;
      }
      this.players[BLACK] = pb;
      this.players[WHITE] = pw;
    } catch (err) {
      if (token !== this.turnToken || this._disposed) return;
      this.status = "paused";
      this.lastError = err?.message || String(err);
      this._emit("error", { message: this.lastError });
      this._emitState();
      return;
    }

    this.status = autoStart ? "playing" : "paused";
    this._emitState();
    if (autoStart) {
      this._runTurn();
    }
  }

  async setPlayer(color, spec) {
    if (color !== BLACK && color !== WHITE) return;
    const pToken = ++this._playerTokens[color];
    const isActiveColor = this.board.toPlay === color;
    const shouldResume =
      this.status === "playing" || this.status === "thinking" || this.status === "idle";
    if (isActiveColor && (this.status === "thinking" || this.status === "playing")) {
      this._cancelActiveTurn();
    }
    this.lastError = null;
    this.playerSpecs[color] = { id: spec.id, config: { ...(spec.config || {}) } };
    if (
      isActiveColor &&
      !this.board.gameOver &&
      this.resignedBy === null &&
      this.status !== "scoring" &&
      this.status !== "paused"
    ) {
      this.status = "idle";
      this._emitState();
    }
    await this._disposePlayer(color);
    if (pToken !== this._playerTokens[color] || this._disposed) return;

    let player;
    try {
      player = await this._createAndInitPlayer(
        color,
        this.playerSpecs[color],
        () => pToken !== this._playerTokens[color]
      );
    } catch (err) {
      if (pToken !== this._playerTokens[color] || this._disposed) return;
      this.status = "paused";
      this.lastError = err?.message || String(err);
      this._emit("error", { message: this.lastError });
      this._emitState();
      return;
    }
    if (pToken !== this._playerTokens[color] || this._disposed) {
      await player.dispose?.();
      return;
    }
    if (player?.config && typeof player.config === "object") {
      Object.assign(player.config, this.playerSpecs[color].config);
    }
    this.players[color] = player;

    if (
      !this.board.gameOver &&
      this.resignedBy === null &&
      this.status !== "scoring" &&
      shouldResume
    ) {
      if (this.board.toPlay === color || !this._loopRunning) {
        this.status = "playing";
        this._emitState();
        this._runTurn();
      } else {
        this._emitState();
      }
    } else {
      this._emitState();
    }
  }

  setKomi(komi) {
    const k = Number(komi);
    if (!Number.isFinite(k)) return;
    this.board.komi = k;
    for (let i = 0; i < this.snapshots.length; i++) {
      this.snapshots[i].komi = k;
    }
    if (this.status === "gameover" && this.resignedBy === null) {
      const info = buildResultInfo(
        this.board,
        null,
        this._playerDisplayName(BLACK),
        this._playerDisplayName(WHITE),
        this.deadStones
      );
      this.resultInfo = info;
      this.lastResultText = info.shortCode;
    }
    this._emitState();
  }

  updatePlayerConfig(color, partialConfig = {}) {
    if (color !== BLACK && color !== WHITE) return;
    if (!this.playerSpecs[color]) return;
    this.playerSpecs[color].config = {
      ...(this.playerSpecs[color].config || {}),
      ...partialConfig,
    };
    const player = this.players[color];
    if (player?.config && typeof player.config === "object") {
      Object.assign(player.config, partialConfig);
    }
    this._emitState();
  }

  async swapPlayers() {
    const blackSpec = {
      id: this.playerSpecs[WHITE].id,
      config: { ...(this.playerSpecs[WHITE].config || {}) },
    };
    const whiteSpec = {
      id: this.playerSpecs[BLACK].id,
      config: { ...(this.playerSpecs[BLACK].config || {}) },
    };
    this._cancelActiveTurn();
    const token = ++this.turnToken;
    this._playerTokens[BLACK]++;
    this._playerTokens[WHITE]++;
    this.lastError = null;
    this.deadStones = new Set();
    this.scoringMeta = null;
    this.playerSpecs = { [BLACK]: blackSpec, [WHITE]: whiteSpec };
    await this._disposePlayer(BLACK);
    await this._disposePlayer(WHITE);
    if (token !== this.turnToken || this._disposed) return;
    const isStale = () => token !== this.turnToken;
    try {
      const [pb, pw] = await Promise.all([
        this._createAndInitPlayer(BLACK, blackSpec, isStale),
        this._createAndInitPlayer(WHITE, whiteSpec, isStale),
      ]);
      if (token !== this.turnToken || this._disposed) {
        await pb.dispose?.();
        await pw.dispose?.();
        return;
      }
      this.players[BLACK] = pb;
      this.players[WHITE] = pw;
    } catch (err) {
      if (token !== this.turnToken || this._disposed) return;
      this.status = "paused";
      this.lastError = err?.message || String(err);
      this._emit("error", { message: this.lastError });
      this._emitState();
      return;
    }
    if (!this.board.gameOver && this.resignedBy === null && this.status !== "paused") {
      this.status = "playing";
      this._emitState();
      this._runTurn();
    } else {
      this._emitState();
    }
  }

  playHumanMove(action) {
    if (this.board.gameOver || this.resignedBy !== null || this.status === "scoring") return false;
    const color = this.board.toPlay;
    if (!this._isHumanColor(color)) return false;
    const player = this.players[color];
    if (!player || typeof player.submitMove !== "function") return false;
    if (action !== "resign" && action !== "pass") {
      if (!this.board.isLegal(action)) return false;
    }
    return player.submitMove(action);
  }

  resignCurrent() {
    if (this.board.gameOver || this.resignedBy !== null) return;
    const isHva = this._isHumanColor(BLACK) !== this._isHumanColor(WHITE);
    const color = isHva
      ? this._isHumanColor(BLACK)
        ? BLACK
        : WHITE
      : this.board.toPlay;
    this._cancelActiveTurn();
    this.deadStones = new Set();
    this.scoringMeta = null;
    this._finalizeGame(color);
  }

  undo() {
    if (this.snapshots.length <= 1) return;
    this._cancelActiveTurn();
    this.lastError = null;
    this.deadStones = new Set();
    this.scoringMeta = null;

    if (this.resignedBy !== null) {
      this.resignedBy = null;
      this.lastResultText = "";
      this.resultInfo = null;
      this.status = this._isHumanColor(this.board.toPlay) ? "playing" : "paused";
      this._emitState();
      if (this._isHumanColor(this.board.toPlay)) this._runTurn();
      return;
    }

    const colorToMove = this.board.toPlay;
    const isHva = this._isHumanColor(BLACK) !== this._isHumanColor(WHITE);
    let popCount = 1;
    if (isHva && this._isHumanColor(colorToMove) && this.snapshots.length >= 3) {
      popCount = 2;
    }
    const targetLen = Math.max(1, this.snapshots.length - popCount);
    this.snapshots.length = targetLen;
    this.analysisHistory.length = targetLen;
    this.board = GoBoard.fromSnapshot(this.snapshots[targetLen - 1]);
    this.resignedBy = null;
    this.lastResultText = "";
    this.resultInfo = null;

    const resumeNow = this._isHumanColor(this.board.toPlay);
    this.status = resumeNow ? "playing" : "paused";
    this._emitState();
    if (resumeNow) {
      this._runTurn();
    }
  }

  pause() {
    if (this.status === "gameover" || this.status === "paused" || this.status === "scoring") return;
    this._cancelActiveTurn();
    this.status = "paused";
    this._emitState();
  }

  resume() {
    if (this.board.gameOver || this.resignedBy !== null || this.status === "scoring") return;
    this.lastError = null;
    this.status = "playing";
    this._emitState();
    this._runTurn();
  }

  async stepOnce() {
    if (this.board.gameOver || this.resignedBy !== null || this.status === "scoring") return;
    if (this.status === "thinking") return;
    this.lastError = null;
    await this._runTurn({ singleStep: true });
  }

  _pickEstimatorPlayer() {
    const rank = {
      "katago-b28c512nbt": 3,
      "katago-b12c192": 2,
      "katago-b10c128": 1,
    };
    const candidates = [];
    for (const color of [this.board.toPlay, this.board.toPlay === BLACK ? WHITE : BLACK]) {
      const player = this.players[color];
      if (!player || typeof player.evaluatePosition !== "function") continue;
      const specId = this.playerSpecs[color]?.id || "";
      const desc = this.registry.get(specId);
      candidates.push({
        color,
        player,
        priority: rank[specId] ?? 0,
        name: desc?.shortName || desc?.name || "KataGo",
      });
    }
    candidates.sort((a, b) => b.priority - a.priority);
    return candidates[0] || null;
  }

  async _estimateDeadStonesForCurrentBoard(token, { signal } = {}) {
    const snap = this.board.toSnapshot();
    const estimator = this._pickEstimatorPlayer();
    let evalRes = null;
    let estimatorName = null;

    try {
      if (estimator) {
        estimatorName = estimator.name;
        evalRes = await estimator.player.evaluatePosition(snap, { signal });
      } else if (this.positionEvaluator) {
        evalRes = await this.positionEvaluator(snap, {
          signal,
          onStatus: (statusInfo) => {
            if (token !== this.turnToken || this._disposed) return;
            this.lastThinking = {
              color: this.board.toPlay,
              playerName: "KataGo",
              ...statusInfo,
            };
            this._emit("thinking", this.lastThinking);
          },
        });
        estimatorName = evalRes?.estimatorName || "KataGo b10c128";
      }
    } catch {
      evalRes = null;
    }

    if (token !== this.turnToken || this._disposed || signal?.aborted) {
      return null;
    }

    if (evalRes?.blackOwnership) {
      return {
        deadStones: detectDeadStonesFromOwnership(this.board, evalRes.blackOwnership, 0.5),
        source: "katago",
        estimatorName: evalRes.estimatorName || estimatorName || "KataGo",
        blackWinrate: evalRes.blackWinrate,
        blackScoreLead: evalRes.blackScoreLead,
        blackOwnership: evalRes.blackOwnership,
        backend: evalRes.backend || null,
      };
    }

    const latestOwn = this.analysisHistory[this.analysisHistory.length - 1]?.blackOwnership;
    if (latestOwn) {
      return {
        deadStones: detectDeadStonesFromOwnership(this.board, latestOwn, 0.5),
        source: "cached",
        estimatorName: this.analysisHistory[this.analysisHistory.length - 1]?.playerName || "KataGo",
      };
    }

    return {
      deadStones: new Set(),
      source: "manual",
      estimatorName: null,
    };
  }

  async enterScoringPhase({ fromGameOver = false } = {}) {
    if (this._disposed || this.resignedBy !== null) return;
    if (!fromGameOver && this.status === "gameover") return;

    this._cancelActiveTurn();
    this.lastError = null;
    const token = ++this.turnToken;
    const abort = new AbortController();
    this.activeAbort = abort;

    this.deadStones = new Set();
    this.status = "scoring";
    this.scoringMeta = {
      source: "manual",
      estimating: true,
      enteredFromGameOver: fromGameOver,
      estimatorName: null,
      manuallyEdited: false,
    };
    this._emitState();

    const est = await this._estimateDeadStonesForCurrentBoard(token, { signal: abort.signal });
    if (!est || token !== this.turnToken || this._disposed || this.status !== "scoring") {
      return;
    }
    this.activeAbort = null;
    this.lastThinking = null;
    this.deadStones = est.deadStones;
    this.scoringMeta = {
      source: est.source,
      estimating: false,
      enteredFromGameOver: fromGameOver,
      estimatorName: est.estimatorName,
      manuallyEdited: false,
    };
    this._emitState();
  }

  toggleDeadGroup(action) {
    if (this.status !== "scoring") return false;
    const chain = this.board.getGroupStones(action);
    if (chain.length === 0) return false;
    const markDead = !chain.every((pos) => this.deadStones.has(pos));
    for (const pos of chain) {
      if (markDead) this.deadStones.add(pos);
      else this.deadStones.delete(pos);
    }
    if (this.scoringMeta) {
      this.scoringMeta = { ...this.scoringMeta, manuallyEdited: true };
    }
    this._emitState();
    return true;
  }

  clearDeadStones() {
    if (this.status !== "scoring") return;
    this.deadStones = new Set();
    if (this.scoringMeta) {
      this.scoringMeta = { ...this.scoringMeta, manuallyEdited: true };
    }
    this._emitState();
  }

  acceptScore() {
    if (this.status !== "scoring") return;
    this._cancelActiveTurn();
    this.scoringMeta = null;
    this._finalizeGame(null);
  }

  resumeFromScoring() {
    if (this.status !== "scoring") return;
    this._cancelActiveTurn();
    this.deadStones = new Set();
    this.scoringMeta = null;
    this.lastError = null;

    if (this.board.gameOver && this.snapshots.length > 1) {
      const isHva = this._isHumanColor(BLACK) !== this._isHumanColor(WHITE);
      this.snapshots.length = this.snapshots.length - 1;
      this.analysisHistory.length = this.snapshots.length;
      this.board = GoBoard.fromSnapshot(this.snapshots[this.snapshots.length - 1]);
      if (isHva && !this._isHumanColor(this.board.toPlay) && this.snapshots.length > 1) {
        this.snapshots.length = this.snapshots.length - 1;
        this.analysisHistory.length = this.snapshots.length;
        this.board = GoBoard.fromSnapshot(this.snapshots[this.snapshots.length - 1]);
      }
    }

    const resumeNow = !this.isAiVsAi && !this.board.gameOver;
    this.status = resumeNow ? "playing" : "paused";
    this._emitState();
    if (resumeNow) {
      this._runTurn();
    }
  }

  async _runTurn({ singleStep = false } = {}) {
    if (this._disposed || this.board.gameOver || this.resignedBy !== null || this.status === "scoring") return;
    if (this._loopRunning && !singleStep) return;

    const color = this.board.toPlay;
    const player = this.players[color];
    if (!player) {
      if (this.status !== "idle") {
        this.status = "idle";
        this._emitState();
      }
      return;
    }

    const desc = this.registry.get(this.playerSpecs[color]?.id);
    const token = ++this.turnToken;
    const abort = new AbortController();
    this.activeAbort = abort;
    this._loopRunning = true;

    const isHuman = this._isHumanColor(color);
    this.status = isHuman ? "playing" : "thinking";
    this.lastThinking = isHuman
      ? null
      : {
          color,
          playerName: desc?.shortName || desc?.name || "AI",
          phase: "thinking",
          message: "Thinking…",
          simsCompleted: 0,
          simsTarget: this.playerSpecs[color]?.config?.sims ?? 0,
        };
    this._emitState();

    try {
      const snap = this.board.toSnapshot();
      const result = await player.chooseMove(snap, {
        signal: abort.signal,
        onProgress: (info) => {
          if (token !== this.turnToken || this._disposed) return;
          this.lastThinking = {
            color,
            playerName: desc?.shortName || desc?.name || "AI",
            ...info,
          };
          this._emit("thinking", this.lastThinking);
        },
      });

      if (token !== this.turnToken || this._disposed || abort.signal.aborted) {
        return;
      }

      this.activeAbort = null;
      this.lastThinking = null;

      if (!result) return;

      if (result.action === "resign") {
        const resignAnalysis = normalizeAnalysis(result.analysis, {
          playerName: desc?.shortName || desc?.name || null,
          backend: result.analysis?.backend || null,
        });
        if (resignAnalysis) {
          const curPly = this.snapshots.length - 1;
          this.analysisHistory[curPly] = {
            ...resignAnalysis,
            forPly: curPly,
            forColor: color,
            showCandidatesOnBoard: false,
          };
        }
        this._finalizeGame(color);
        return;
      }

      let action =
        result.action === "pass" ? this.board.passAction : Math.trunc(result.action);
      if (!this.board.isLegal(action)) {
        action = this.board.passAction;
      }

      const normAnalysis = normalizeAnalysis(result.analysis, {
        playerName: desc?.shortName || desc?.name || null,
        backend: result.analysis?.backend || null,
      });

      const prevCaptured =
        color === BLACK ? this.board.capturedByBlack : this.board.capturedByWhite;
      this.board.play(action);
      const nextCaptured =
        color === BLACK ? this.board.capturedByBlack : this.board.capturedByWhite;
      const captured = nextCaptured - prevCaptured;

      const plyBefore = this.snapshots.length - 1;
      if (normAnalysis) {
        this.analysisHistory[plyBefore] = {
          ...normAnalysis,
          forPly: plyBefore,
          forColor: color,
          showCandidatesOnBoard: true,
        };
      }
      this.snapshots.push(this.board.toSnapshot());
      this.analysisHistory.push(
        normAnalysis
          ? {
              ...normAnalysis,
              forPly: plyBefore,
              forColor: color,
              showCandidatesOnBoard: false,
            }
          : null
      );

      this._emit("move", {
        color,
        action,
        coord: actionToGtp(action, this.board.boardSize),
        captured,
        ply: this.board.moveCount,
        analysis: normAnalysis,
      });

      if (this.board.gameOver) {
        if (!this._isHumanColor(BLACK) && !this._isHumanColor(WHITE)) {
          const est = await this._estimateDeadStonesForCurrentBoard(token, { signal: abort.signal });
          if (token !== this.turnToken || this._disposed || abort.signal.aborted) {
            return;
          }
          this.deadStones = est ? est.deadStones : new Set();
          this._finalizeGame(null);
          return;
        }
        await this.enterScoringPhase({ fromGameOver: true });
        return;
      }

      if (singleStep) {
        this.status = "paused";
        this._emitState();
        return;
      }

      this.status = "playing";
      this._emitState();

      this._loopRunning = false;
      const delayMs = this._isHumanColor(color) || this._isHumanColor(this.board.toPlay) ? 0 : 120;
      setTimeout(() => {
        if (token === this.turnToken && !this._disposed && this.status === "playing") {
          this._runTurn();
        }
      }, delayMs);
      return;
    } catch (err) {
      if (abort.signal.aborted || token !== this.turnToken || this._disposed) return;
      this.activeAbort = null;
      this.lastThinking = null;
      this.status = "paused";
      this.lastError = err?.message || String(err);
      this._emit("error", { message: this.lastError });
      this._emitState();
    } finally {
      if (token === this.turnToken) {
        this._loopRunning = false;
      }
    }
  }

  exportSgf() {
    const blackDesc = this.registry.get(this.playerSpecs[BLACK]?.id);
    const whiteDesc = this.registry.get(this.playerSpecs[WHITE]?.id);
    return boardExportSgf(this.board, {
      blackName: blackDesc ? blackDesc.name : "Black",
      whiteName: whiteDesc ? whiteDesc.name : "White",
      result: this.lastResultText || "",
    });
  }

  async dispose() {
    this._disposed = true;
    this._cancelActiveTurn();
    await this._disposePlayer(BLACK);
    await this._disposePlayer(WHITE);
  }
}
