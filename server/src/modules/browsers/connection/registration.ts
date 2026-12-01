/**
 * Recording an admitted browser: the control plane adopts the session, the
 * registry lists it, and usage starts counting.
 */
import { isPublicPersona, publicPersonaId } from '../../personas/index.ts';
import { control, hash } from '../../control/service.ts';
import { registry } from '../registry.ts';
import { metrics } from '../../../platform/metrics.ts';
import * as usage from '../../../platform/usage.ts';
import { track, versionOf, UNKNOWN_VERSION } from '../../telemetry/index.ts';
import { isInternal } from '../../../drivers/vocabulary.ts';
import * as keyConfig from '../../config/service.ts';
import { isProvisioned } from '../../../drivers/sandbox.ts';
import {
  ACTION_NAME,
  CLAIMABLE_PROVIDERS,
  CLOUD_PROVIDER,
  CloseCode,
  DEFAULT_PROVIDER,
  MAX_ANNOUNCED_ACTIONS,
  MAX_BROWSERS_PER_KEY,
  SERVER_RUN,
} from './constants.ts';
import { releaseBrowser } from './release.ts';
import { container } from '../../../app/container.ts';

/** The persona fields registration uses. */
export interface PersonaSlot {
  /** Persona id. */
  id: string;
  /** Its concurrency cap, enforced by the control plane too. */
  maxConcurrent: number;
}

/** What registration needs to know about the browser. */
export interface Registration {
  /** Key it registers under. */
  apiKey: string;
  /** Its id. */
  browserId: string;
  /** The persona it runs as. */
  persona: PersonaSlot;
  /** Its socket. */
  ws: any;
  /** The credential as presented, kept for live-view re-checks. */
  authToken: string;
  /** Authenticated before this socket can claim the previous registration. */
  cloudVerified?: boolean;
}

/**
 * A cloud sandbox says so at enrolment; the dashboard's Stop needs to know,
 * because stopping a cloud browser means destroying its sandbox.
 */
export function providerOf(browserId: string, claimed?: string) {
  if (isProvisioned(browserId)) return CLOUD_PROVIDER;
  return CLAIMABLE_PROVIDERS.includes(claimed) ? claimed : DEFAULT_PROVIDER;
}

/** A managed browser must present the enrolment token its session was created with. */
export async function checkEnrolment(browserId: string, token?: string, persona?: string) {
  const durable = await control().store.get('session', browserId);
  if (isPublicPersona(durable?.persona) || isPublicPersona(persona)) verifyPublic(durable, browserId, persona);
  if (durable?.hostedProvider || durable?.cleanup?.kind === 'vendor')
    throw new Error('Hosted vendor connection required');
  if (durable?.enrollmentHash && durable.enrollmentHash !== hash(String(token || ''))) {
    throw new Error('Managed browser enrollment token required');
  }
  return Boolean(durable?.enrollmentHash);
}

/** The control plane adopts the session under the key and persona caps. */
export async function adopt(reg: Registration, provider: string) {
  await control().adopt(reg.apiKey, {
    id: reg.browserId,
    provider,
    persona: reg.persona.id,
    personaLimit: reg.persona.maxConcurrent,
    maxConcurrent: MAX_BROWSERS_PER_KEY,
  });
}

/** The platforms the desktop app reports; anything else is text a client made up, and reads as unknown. */
const PLATFORMS = new Set(['MacIntel', 'Win32', 'Linux x86_64', 'Linux aarch64']);

/** A desktop's platform as the event names it: one of the known values, else unknown. */
const platformOf = (reported: unknown) => (PLATFORMS.has(String(reported)) ? String(reported) : 'unknown');

/**
 * Remembers that this key has a desktop and which version it runs. The first
 * connect is the one worth telling the owner about; one on another version
 * than last time is an update that landed.
 */
async function noteDesktop(reg: Registration, msg) {
  const { desktop_seen_at: seen, desktop_version: from } = keyConfig.get(reg.apiKey);
  const [platform, version] = [platformOf(msg.host_platform), versionOf(msg.app_version)];
  await keyConfig.set(reg.apiKey, { desktop_seen_at: new Date().toISOString(), desktop_version: version });
  track.desktopConnected(reg.apiKey, { platform, first: !seen, version });
  if (from && from !== version && version !== UNKNOWN_VERSION)
    track.desktopUpdated(reg.apiKey, { platform, from, to: version });
}

/** Lists the browser in the registry and starts its usage clock synchronously. */
export function enlist(reg: Registration, provider: string, msg) {
  clearConcurrent(reg.browserId, reg.apiKey);
  addToRegistry(reg, provider, msg);
  usage.browserConnected(reg.apiKey, reg.browserId, SERVER_RUN.has(provider));
  metrics.wsConnections.inc({ outcome: 'ok' });
  metrics.browsersConnected.set({}, registry.browsers.size);
}

/** Records desktop telemetry and cloud billing attribution once listed. */
export async function list(reg: Registration, provider: string, msg) {
  if (provider === DEFAULT_PROVIDER) await noteDesktop(reg, msg);
  // Before the welcome: the proxy it is given depends on its owner's plan.
  if (SERVER_RUN.has(provider)) await container.billing.entitlements.attribute(reg.apiKey);
}

/** Releases an earlier registration if a concurrent handshake reached the registry first. */
function clearConcurrent(browserId: string, apiKey: string) {
  const existing = registry.get(browserId);
  if (!existing) return;
  if (existing.apiKey !== apiKey) throw new Error('browser_id registered to a different key');
  releaseBrowser(browserId, existing, 'reconnected');
  try {
    existing.ws.close(CloseCode.REPLACED, 'Replaced by new connection');
  } catch {}
}

/**
 * The actions a browser said it does, or null to use the Oya list: an older
 * app sends none, and a list that is not an array of plain action names, or
 * is too long, is a client misbehaving. Its names are only ever compared,
 * never used as keys, so "__proto__" is as harmless here as any other name.
 */
function announcedActions(announced: unknown): string[] | null {
  if (announced === undefined) return null;
  const usable = Array.isArray(announced) && announced.length <= MAX_ANNOUNCED_ACTIONS;
  // Internal names are dropped: only the server sends them, and the detail must not advertise what callers are refused.
  if (usable && announced.every((a) => typeof a === 'string' && ACTION_NAME.test(a)))
    return announced.filter((a) => !isInternal(a)).sort();
  console.warn('[connection] a browser announced an unusable action list; using the Oya list');
  return null;
}

/** The registry entry: what the dashboard and the command path see of the browser. */
function addToRegistry(reg: Registration, provider: string, msg) {
  const { apiKey, browserId, persona, ws, authToken, cloudVerified } = reg;
  const name = msg.browser_name || 'Browser';
  const actions = announcedActions(msg.actions);
  const offered = { cdp: msg.cdp === true, profileSync: msg.profile_sync === true, actions };
  registry.add(browserId, { ws, apiKey, name, cloudVerified, clientType: 'oya', persona, provider, ...offered });
  registry.get(browserId).authToken = authToken;
}

/** A public session must enroll as the exact isolated identity from its durable reservation. */
function verifyPublic(row, id, requested) {
  if (!row?.enrollmentHash || row.persona !== publicPersonaId(id) || requested !== row.persona)
    throw Error('Public lookup enrollment mismatch');
}
