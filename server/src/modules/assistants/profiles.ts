/** Expose only the project-owned device settings that a fresh assistant browser may inherit. */
import { container } from '../../app/container.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
/** Pick only public device attributes even when the source is a mirrored signed-in browser. */
function device(persona) {
  const fp = container.personas.fingerprintFor(persona);
  return { platform: fp.navigator.platform, locale: fp.locale, timezone: fp.timezone };
}
/** Return a small picker catalog without profile storage or proxy details. */
export const profiles = async (key) =>
  (await container.personas.savedProfiles(key)).map((p) => ({ id: p.id, name: p.name, ...device(p) }));
/** Recheck project ownership both on assignment and just before reserving a browser. */
export async function profileSettings(key, id) {
  if (id === null || id === undefined) return null;
  const persona = typeof id === 'string' && id.length > 0 && (await container.personas.savedProfiles(key, id))[0];
  if (!persona)
    throw new HttpError(Status.BAD_REQUEST, 'Browser profile unavailable. Choose another profile or Fresh browser.');
  return device(persona);
}
