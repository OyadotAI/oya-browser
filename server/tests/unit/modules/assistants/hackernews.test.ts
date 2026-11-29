/** Verify upstream errors and cancellation without calling the public service. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { latestStories } from '../../../../src/modules/assistants/hackernews.ts';
it('reports provider failure as unavailable and propagates turn cancellation', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ successful: false }));
  assert.match((await latestStories(new AbortController().signal)).error, /unavailable/);
  await assert.rejects(latestStories(AbortSignal.abort()), { name: 'AbortError' });
});
