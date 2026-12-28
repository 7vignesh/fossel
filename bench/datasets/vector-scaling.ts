/**
 * Deterministic, seeded scaling corpora for the vector indexing benchmark
 * (#296).
 *
 * Each corpus reuses the hand-written needles, decoys and 30 labelled queries
 * from `scale-1k` (15 exact-symbol, 15 paraphrase) and extends the filler pool
 * to the requested size. Fillers are template-generated from a fixed vocabulary
 * with sequential ids, so notes and keys stay unique at 50k and the corpus can
 * be rebuilt byte-for-byte from the seed on every platform.
 *
 * SYNTHETIC BY DESIGN. Sizes probe how latency/storage/memory scale with the
 * built-in 256-dimensional feature-hashed vectors; they do not predict corpus
 * sizes for any specific repository.
 */

import type { BenchDataset, BenchMemory, BenchQuery } from "../lib/harness.js";
import { scale1k } from "./scale-1k.js";

export const VECTOR_SCALING_SEED = 20261228;
export const VECTOR_SCALING_SIZES = [1000, 10000, 50000] as const;
export type VectorScalingSize = (typeof VECTOR_SCALING_SIZES)[number];

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const FILLER_ADJECTIVES = [
  "amber",
  "basalt",
  "cedar",
  "dusk",
  "ember",
  "flint",
  "grove",
  "ivory",
  "juniper",
  "kelp",
  "linen",
  "marble",
  "nickel",
  "ochre",
  "pearl",
  "quartz",
  "russet",
  "slate",
  "tundra",
  "umber",
] as const;

const FILLER_NOUNS = [
  "crate",
  "pallet",
  "lantern",
  "compass",
  "kettle",
  "barrel",
  "ladder",
  "banner",
  "basket",
  "anchor",
  "wicket",
  "ribbon",
  "candle",
  "beacon",
  "bucket",
  "locket",
  "spindle",
  "prism",
] as const;

const FILLER_LOCATIONS = [
  "aisle",
  "bay",
  "cellar",
  "corridor",
  "dock",
  "granary",
  "hangar",
  "loft",
  "pantry",
  "quarry",
  "shed",
  "terrace",
  "vault",
  "warehouse",
  "yard",
  "annex",
  "depot",
  "foundry",
  "gallery",
  "pavilion",
] as const;

const BASE_MEMORIES = scale1k.memories.filter(
  (memory) => memory.key.startsWith("n-") || memory.key.startsWith("d-"),
);

const BASE_QUERIES: BenchQuery[] = scale1k.queries.map((query) => ({
  ...query,
  relevant: [...query.relevant],
}));

function makeFiller(rng: Rng, index: number): BenchMemory {
  const sequence = String(index + 1).padStart(5, "0");
  const adjective = pick(rng, FILLER_ADJECTIVES);
  const noun = pick(rng, FILLER_NOUNS);
  const location = pick(rng, FILLER_LOCATIONS);
  const shelf = 1 + Math.floor(rng() * 999);
  const bin = 1 + Math.floor(rng() * 99);
  return {
    key: `f-x-${sequence}`,
    note: `Inventory record ${sequence}: ${adjective} ${noun} sits in ${location} shelf ${shelf} bin ${bin}. Status nominal.`,
    type: "general",
    tags: ["inventory", adjective, noun],
  };
}

export function buildVectorScalingDataset(
  size: number,
  seed: number = VECTOR_SCALING_SEED,
): BenchDataset {
  if (!Number.isInteger(size) || size < BASE_MEMORIES.length) {
    throw new Error(
      `vector-scaling size must be an integer >= ${BASE_MEMORIES.length}, got ${String(size)}`,
    );
  }
  const rng = mulberry32(seed);
  const fillerCount = size - BASE_MEMORIES.length;
  const fillers: BenchMemory[] = [];
  for (let index = 0; index < fillerCount; index += 1) {
    fillers.push(makeFiller(rng, index));
  }
  const memories = shuffle(rng, [...BASE_MEMORIES, ...fillers]);
  return {
    name: `fossel-vector-scaling-${size}`,
    description: `Synthetic ${size.toLocaleString("en-US")}-document developer-memory corpus with 30 labelled queries (15 exact-symbol, 15 paraphrase) from scale-1k plus deterministic inventory fillers. Seeded with ${seed}.`,
    repo: "acme/platform",
    memories,
    queries: BASE_QUERIES.map((query) => ({ ...query, relevant: [...query.relevant] })),
  };
}
