# Web Go

A **100% client-side, zero-backend Go web application** defaulting to **19×19** and powered exclusively by **KataGo ONNX** neural networks running directly in your browser via [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/) (WebGPU with automatic WASM CPU fallback).

**Live App:** https://ferryzhou.github.io/web-go/

## Features

- **19×19 Default** (also supports `13×13`, `9×9`, and `7×7`, standard komi `7.5`, Tromp-Taylor / Chinese rules with 64-bit Zobrist positional superko).
- **Zero Backend** — pure static HTML, Vanilla CSS, and ES-module JavaScript. Models stream directly from Hugging Face with browser Cache API persistence.
- **Strictly Decoupled UI & Player Architecture** — `ui/` interacts solely with `GameController` and the pluggable `GoPlayer` contract (`Human vs KataGo`, `KataGo vs KataGo`, `Human vs Human`).
- **Dual KataGo ONNX Schema Support** — auto-detects both `gobanlens` (`bin_inputs` / `policy_board`) and `kaya`/`katago-onnx` (`bin_input` / `policy`, including multi-head policy outputs and pre-tanh ownership).
- **Live Analysis & Game Flow** — winrate bar, score lead, clickable winrate history graph, Top-5 candidate table & board overlay, ownership heatmap, move numbers, move-history review (`←` / `→` / `Esc`), Pause/Step AI vs AI, Undo, Resign, clear WIN/LOSS/DRAW result card, and SGF export.
- **Themes & Sound** — dark and light themes plus optional Web Audio stone clack.

## Included KataGo Models

All built-in models are **MIT-licensed** KataGo weights streamed on demand and cached in your browser:

| Player | Model | Size | Schema | Notes |
| --- | --- | --- | --- | --- |
| **KataGo b10c128 (Fast)** *(default)* | `kata1-b10c128` (`fp16` / `int8`) | 5.8 MB / 3.2 MB | `gobanlens` | Fast download, smooth 19×19 play on CPU or WebGPU |
| **KataGo b12c192 Super-Brain (Strong)** | `superbrain_b12c192` (`fp16` / `int8`) | 12.0 MB / 6.1 MB | `gobanlens` | Distilled from `b28c512nbt` (200 visits) across 9×9–19×19 |
| **KataGo b28c512nbt (Pro Flagship)** | `kata1-b28c512nbt` (`uint8` / `fp16`) | 71.7 MB / 140.2 MB | `kaya` | Official 28-block 512-channel KataGo (~14,040 Elo); WebGPU recommended for multi-visit search |
| **Custom KataGo (.onnx file)** | Local user file | — | auto-detected | Load any local KataGo ONNX model independently for Black or White |

## Architecture

```text
index.html              Semantic page shell (GitHub Pages root)
styles.css              Dark / light Vanilla CSS design system
core/
  go_board.js           Tromp-Taylor Go engine, 64-bit Zobrist superko, SGF export
  katago_features.js    Exact KataGo fillRowV7 encoder + gobanlens/kaya decoders
  mcts.js               Batched PUCT MCTS search
  player_interface.js   GoPlayer contract & PlayerRegistry
  game_controller.js    Decoupled state machine & result scoring
players/
  human_player.js       HumanPlayer adapter
  katago_player.js      Unified KataGoPlayer & model descriptors
  worker_client.js      Singleton Web Worker bridge
  register_players.js   Registry setup & 19×19 quick presets
workers/
  ai_worker.js          ES-module Web Worker hosting ORT Web + Cache API + MCTS
ui/
  board_view.js         Pure SVG 760×760 Go board renderer
  analysis_view.js      Winrate bar, score lead, SVG chart, Top-5 table
  app.js                DOM wiring, themes, sound, keyboard review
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
