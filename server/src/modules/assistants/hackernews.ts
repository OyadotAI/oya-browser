/** Provide public headlines without sending contact text, identifiers or credentials to the news site. */
import { COMPOSIO_TIMEOUT_MS, HEADLINE_CHARS, STORY_LIMIT } from './constants.ts';
const ACTION = 'HACKERNEWS_GET_LATEST_POSTS';
/** The upper-case provider name cannot collide with a builder function. */
export const newsTool = {
  type: 'function',
  function: {
    name: ACTION,
    description: 'Read the latest public Hacker News stories.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};
/** The provider receives only a fixed public feed request. */
export async function latestStories(signal: AbortSignal) {
  try {
    const res = await fetch('https://backend.composio.dev/api/v3.1/tools/execute/' + ACTION, request(signal));
    return stories(res.ok && (await res.json()));
  } catch {
    signal.throwIfAborted();
    return { error: 'Hacker News is unavailable. Try again later.' };
  }
}
/** Drop unrelated response fields before returning the bounded feed. */
function stories(result) {
  if (result.successful !== true || !Array.isArray(result.data?.hits)) throw Error();
  return result.data.hits.slice(0, STORY_LIMIT).filter(valid).map(story);
}
/** No model arguments can change the action, project credential or destination. */
function request(signal: AbortSignal): RequestInit {
  return {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.COMPOSIO_API_KEY || '' },
    body: JSON.stringify({ version: '20261101_00', arguments: { size: STORY_LIMIT, tags: ['story'] } }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(COMPOSIO_TIMEOUT_MS)]),
  };
}
/** Only public story identifiers and bounded plain text cross back to the assistant. */
const valid = (hit) => typeof hit?.title === 'string' && typeof hit.objectID === 'string' && /^\d+$/.test(hit.objectID);
/** Link to the public discussion by ID, independent of the external article URL. */
const story = (hit) => ({
  title: hit.title.slice(0, HEADLINE_CHARS),
  url: 'https://news.ycombinator.com/item?id=' + hit.objectID,
});
