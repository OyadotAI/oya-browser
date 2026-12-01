/** Resource budgets for builder-supplied code, independent of the server's model worker. */
export const PROGRAM_LIMIT = {
  tools: 12,
  inputs: 8,
  steps: 6,
  name: 48,
  description: 300,
  source: 4_000,
  definition: 48_000,
  /** Aggregate UTF-8 JSON bytes available for function-owned read-only reference data. */
  attachmentBytes: 131_072,
  input: 24_000,
  output: 8_000,
  envelope: 64_000,
  time: 120,
  /** Parsing the model arguments and attached data inside the guest, before the function's own time starts. */
  load: 1_000,
  /** Includes queue-independent thread startup and WASM initialization under host load. */
  wall: 10_000,
  memory: 8_388_608,
  stack: 131_072,
  workers: 4,
  authors: 2,
  workerHeap: 32,
  calls: 4,
  concurrentObservers: 1,
  observations: 128,
  observerTime: 1_000,
  logLines: 12,
  logChars: 256,
};

/** Defaults for all existing assistants. */
export const EMPTY_PROGRAM = { events: {}, tools: [] };
