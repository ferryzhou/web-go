# Web Go

A **100% client-side, zero-backend Go web application** defaulting to **19×19** (with bundled **11×11 Mini-AZGo** support) and powered by **KataGo** and **mini-alphazero-go** ONNX neural networks running directly in your browser via [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/) (WebGPU with automatic WASM CPU fallback).

**Live App:** https://ferryzhou.github.io/web-go/
**Quick Link (11×11 Mini-AZGo):** https://ferryzhou.github.io/web-go/?preset=human-vs-azgo-11

## Features

- **19×19 Default** (also supports `13×13`, `11×11`, `9×9`, and `7×7`, standard komi `7.5`, Tromp-Taylor / Chinese rules with 64-bit Zobrist positional superko).
- **Handicap Support (Human vs AI)** — standard fixed star-point handicap (`2–9` stones on `19×19`/`13×13`/`11×11`, `2–5` on `9×9`, `2–4` on `7×7`), White plays first, auto-adjusts default komi to `0.5`, raises White AI auto-resign threshold, and exports SGF `HA[]`/`AB[]` properties.
- **Zero Backend** — pure static HTML, Vanilla CSS, and ES-module JavaScript. KataGo models stream directly from Hugging Face with browser Cache API persistence; `Mini-AZGo 11×11` is bundled directly in `models/` for instant offline-ready play.
- **Strictly Decoupled UI & Player Architecture** — `ui/` interacts solely with `GameController` and the pluggable `GoPlayer` contract (`Human vs AI`, `AI vs AI`, `Human vs Human`).
- **Multi-Schema ONNX Support** — auto-detects `gobanlens` (`bin_inputs` / `policy_board`), `kaya`/`katago-onnx` (`bin_input` / `policy`, including multi-head policy outputs and pre-tanh ownership), and `azgo` (`features` 17/23-plane / `policy_logits` / `value` / `ownership` / `score`).
- **Dead-Stone Scoring & AI Auto-Resign** — double-pass or **Score Now** uses KataGo/AI neural ownership to auto-detect dead stones, lets you click any stone group to toggle alive/dead before finalizing, enables dead-stone-aware MCTS pass agreement, and offers toggleable AI Auto-Resign (`< 3%` winrate streak).
- **Live Analysis & Game Flow** — winrate bar, score lead, clickable winrate history graph, Top-5 candidate table & board overlay, ownership heatmap, move numbers, move-history review (`←` / `→` / `Esc`), Pause/Step AI vs AI, Undo, Resign, clear WIN/LOSS/DRAW result card, and SGF export.
- **Themes & Sound** — dark and light themes plus optional Web Audio stone clack.

## Included Models

All built-in KataGo models are **MIT-licensed** weights streamed on demand and cached in your browser; **Mini-AZGo 11×11** is a custom-trained checkpoint bundled directly in this repository:

| Player | Model | Size | Schema | Boards | Notes |
| --- | --- | --- | --- | --- | --- |
| **KataGo b10c128 (Fast)** *(default)* | `kata1-b10c128` (`fp16` / `int8`) | 5.8 MB / 3.2 MB | `gobanlens` | 7×7–19×19 | Fast download, smooth 19×19 play on CPU or WebGPU |
| **KataGo b12c192 Super-Brain (Strong)** | `superbrain_b12c192` (`fp16` / `int8`) | 12.0 MB / 6.1 MB | `gobanlens` | 7×7–19×19 | Distilled from `b28c512nbt` (200 visits) across 9×9–19×19 |
| **KataGo b28c512nbt (Pro Flagship)** | `kata1-b28c512nbt` (`uint8` / `fp16`) | 71.7 MB / 140.2 MB | `kaya` | 7×7–19×19 | Official 28-block 512-channel KataGo (~14,040 Elo); WebGPU recommended for multi-visit search |
| **Mini-AZGo 11×11 (b8c96)** | `models/mini_azgo_11x11_small.onnx` (`fp32`) | 5.6 MB | `azgo` | 11×11 | Custom-trained 8-block 96-channel 23-plane AlphaZero/KataGo ResNet v11 / m7 (4,558 pure self-play games, 38.29M evals; 9–7 vs m6, 14–2 / +338 Elo vs v8, 20–0 / 100% vs GNU Go L10 @ 128 sims, first win vs KataGo b10c128 @ 64v1). Bundled locally — instant load |
| **Custom ONNX (.onnx file)** | Local user file | — | auto-detected | 7×7–19×19 | Load any local KataGo (`gobanlens` / `kaya`) or `mini-alphazero-go` (`azgo`) ONNX model for Black or White |

## Architecture

```text
index.html              Semantic page shell (GitHub Pages root)
styles.css              Dark / light Vanilla CSS design system
models/
  mini_azgo_11x11_small.onnx  Bundled FP32 Mini-AZGo 11×11 (b8c96, 23-plane) model (5.6 MB)
core/
  go_board.js           Tromp-Taylor Go engine, 64-bit Zobrist superko, SGF export
  azgo_features.js      Exact 23-plane (17-plane compatible) mini-alphazero-go encoder + decoder
  katago_features.js    Exact KataGo fillRowV7 encoder + gobanlens/kaya decoders
  mcts.js               Batched PUCT MCTS search
  player_interface.js   GoPlayer contract & PlayerRegistry
  game_controller.js    Decoupled state machine & result scoring
players/
  human_player.js       HumanPlayer adapter
  katago_player.js      Unified neural player & model descriptors (KataGo + Mini-AZGo)
  worker_client.js      Singleton Web Worker bridge
  register_players.js   Registry setup & quick presets (11×11, 19×19, 9×9)
workers/
  ai_worker.js          ES-module Web Worker hosting ORT Web + Cache API + MCTS
ui/
  board_view.js         Pure SVG 760×760 Go board renderer
  analysis_view.js      Winrate bar, score lead, SVG chart, Top-5 table
  app.js                DOM wiring, URL preset support, themes, sound, keyboard review
tests/
  test_katago_web.mjs   Node.js unit, encoder/decoder, controller & boundary tests
scripts/
  verify_webapp.py      Playwright Chromium E2E test suite
```

## Local Development & Tests

Serve the repository root over HTTP (ES modules and Web Workers require HTTP rather than `file://`):

```bash
python3 -m http.server 8080
# Open http://localhost:8080/
```

Run the Node.js test suite:

```bash
node --test tests/test_katago_web.mjs
```

Run the Playwright Chromium end-to-end verification (requires Python `playwright`):

```bash
python3 scripts/verify_webapp.py
```

## Credits & License

Code in this repository is released under the [MIT License](LICENSE).

- [KataGo](https://github.com/lightvector/KataGo) by David J. Wu et al. (MIT License)
- [`dlwj/gobanlens-v3`](https://huggingface.co/dlwj/gobanlens-v3) (`kata1-b10c128` dynamic ONNX, MIT License)
- [`dlwj/gobanlens-superbrain`](https://huggingface.co/dlwj/gobanlens-superbrain) (`superbrain_b12c192` dynamic ONNX, MIT License)
- [`kaya-go/kaya`](https://huggingface.co/kaya-go/kaya) (`kata1-b28c512nbt` dynamic ONNX, MIT License)
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT License)
