/** Bound concurrent sandbox workers and release their slots only after actual termination. */
import { Worker } from 'node:worker_threads';
import { acquire, release } from './capacity.ts';

import { PROGRAM_LIMIT as limit } from './constants.ts';

/** Dispatch fixed trusted worker code; all guest data crosses through structured cloning. */
export async function sandbox(items, signal?: AbortSignal) {
  await acquire(signal);
  try {
    return await job(items, signal);
  } finally {
    release();
  }
}
/** Workers inherit no environment values or process preload arguments. */
async function job(items, caller?: AbortSignal) {
  caller?.throwIfAborted();
  const worker = spawn(items);
  const signal = deadlineFor(caller);
  try {
    return await result(worker, signal);
  } finally {
    await worker.terminate();
  }
}
/** Allocate a disposable, memory-bounded worker with no inherited environment. */
function spawn(items) {
  return new Worker(new URL('./isolate.ts', import.meta.url), {
    workerData: items,
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: limit.workerHeap },
  });
}
/** Settle once on completion, failure, cancellation, or termination. */
function result(worker, signal): Promise<any[]> {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Error('JavaScript execution timed out.')), { once: true });
    worker.once('error', () => reject(Error('JavaScript worker failed.')));
    worker.once('exit', () => reject(Error('JavaScript worker stopped.')));
    worker.once('message', (msg) => (msg.error ? reject(Error(msg.error)) : resolve(msg.values)));
  });
}

/** Either the turn or the worker wall clock may cancel guest execution. */
function deadlineFor(caller?: AbortSignal) {
  const limitSignal = AbortSignal.timeout(limit.wall);
  return caller ? AbortSignal.any([caller, limitSignal]) : limitSignal;
}
