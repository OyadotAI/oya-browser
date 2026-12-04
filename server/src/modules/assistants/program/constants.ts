/** Resource budgets for builder-supplied code, independent of the server's model worker. */
export const PROGRAM_LIMIT = {
  tools: 16,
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

/** The longest an http tool waits for its API: even at PROGRAM_LIMIT.calls per turn, well inside the reply deadline. */
export const HTTP_TOOL_MS = 10_000;
/** The longest path template an http tool may declare. */
export const HTTP_PATH_CHARS = 512;
/** Response bytes read per call, as a multiple of PROGRAM_LIMIT.output, before the text is cut to that limit. */
export const HTTP_BODY_FACTOR = 4;
/** Sizes of an assistant's API connection: its base URL, the contact header's name and the key. */
export const API_LIMIT = { baseUrl: 512, header: 64, secret: 4_096 };

/** How a builder's test message id starts; a fresh one per test, since an API may take one action per id. */
export const PREVIEW_MESSAGE_PREFIX = 'preview-';

/** Defaults for all existing assistants. */
export const EMPTY_PROGRAM = { events: {}, tools: [] };
