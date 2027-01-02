/**
 * Central player registry setup for Web Go (KataGo-only + Human).
 */

import { PlayerRegistry } from "../core/player_interface.js";
import { humanPlayerDescriptor } from "./human_player.js";
import {
  createCustomKataGoDescriptor,
  evaluateWithDefaultKataGo,
  kataGoB10Descriptor,
  kataGoB28Descriptor,
  kataGoSuperBrainDescriptor,
  miniAzgo11SmallDescriptor,
} from "./katago_player.js";

export function createDefaultPositionEvaluator() {
  return (snapshot, opts) => evaluateWithDefaultKataGo(snapshot, opts);
}

export function createDefaultRegistry(getCustomModelForColor) {
  const registry = new PlayerRegistry();
  registry
    .register(humanPlayerDescriptor)
    .register(kataGoB10Descriptor)
    .register(kataGoSuperBrainDescriptor)
    .register(kataGoB28Descriptor)
    .register(miniAzgo11SmallDescriptor)
    .register(createCustomKataGoDescriptor(getCustomModelForColor));
  return registry;
}

export const QUICK_PRESETS = [
  {
    id: "human-vs-azgo-11",
    label: "You vs Mini-AZGo 11×11",
    boardSize: 11,
    komi: 7.5,
    black: { id: "human", config: {} },
    white: { id: "mini-azgo-11x11-small", config: { sims: 64, temperature: 0.0 } },
  },
  {
    id: "azgo-vs-b10-11",
    label: "Mini-AZGo vs b10 11×11",
    boardSize: 11,
    komi: 7.5,
    black: { id: "mini-azgo-11x11-small", config: { sims: 64, temperature: 0.05 } },
    white: { id: "katago-b10c128", config: { sims: 16, precision: "fp16", temperature: 0.05 } },
  },
  {
    id: "human-vs-b10-19",
    label: "You vs b10c128 19×19",
    boardSize: 19,
    komi: 7.5,
    black: { id: "human", config: {} },
    white: { id: "katago-b10c128", config: { sims: 8, precision: "fp16", temperature: 0.0 } },
  },
  {
    id: "human-vs-sb-19",
    label: "You vs Super-Brain 19×19",
    boardSize: 19,
    komi: 7.5,
    black: { id: "human", config: {} },
    white: { id: "katago-b12c192", config: { sims: 4, precision: "fp16", temperature: 0.0 } },
  },
  {
    id: "b10-vs-sb-19",
    label: "b10 vs Super-Brain 19×19",
    boardSize: 19,
    komi: 7.5,
    black: { id: "katago-b10c128", config: { sims: 4, precision: "fp16", temperature: 0.05 } },
    white: { id: "katago-b12c192", config: { sims: 4, precision: "fp16", temperature: 0.05 } },
  },
  {
    id: "human-vs-b10-9",
    label: "You vs b10c128 9×9",
    boardSize: 9,
    komi: 7.5,
    black: { id: "human", config: {} },
    white: { id: "katago-b10c128", config: { sims: 16, precision: "fp16", temperature: 0.0 } },
  },
];
