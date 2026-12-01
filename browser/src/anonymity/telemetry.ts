/**
 * Telemetry removal, disable Google/Chromium phone-home behavior.
 * Must be called BEFORE app.whenReady().
 */
import type { App, Session } from 'electron';

/** Google and Chromium hosts that receive telemetry; subdomains are blocked too. */
const BLOCKED_DOMAINS = [
  'clients1.google.com',
  'clients2.google.com',
  'clients3.google.com',
  'clients4.google.com',
  'clients5.google.com',
  'clients6.google.com',
  'sb-ssl.google.com',
  'safebrowsing.googleapis.com',
  'safebrowsing-cache.google.com',
  'update.googleapis.com',
  'optimizationguide-pa.googleapis.com',
  'content-autofill.googleapis.com',
  'chrome-devtools-frontend.appspot.com',
  'redirector.gvt1.com',
  'accounts.google.com/ListAccounts',
];

/** Chromium features that phone home, switched off together in one --disable-features. */
const DISABLED_FEATURES = [
  'MediaRouter',
  'SafeBrowsing',
  'AutofillServerCommunication',
  'NetworkTimeServiceQuerying',
  'SpareRendererForSitePerProcess',
  'OptimizationHints',
  'Translate',
  // Chrome ships without it now; Electron still exposes window.sharedStorage, which tells the two apart.
  'SharedStorageAPI',
];

/** Switches that stop background traffic, in the order they are applied. */
const TELEMETRY_SWITCHES = [
  'disable-background-networking',
  'disable-client-side-phishing-detection',
  'disable-default-apps',
  'disable-component-update',
  'disable-domain-reliability',
  'disable-sync',
  'metrics-recording-only',
  'no-pings',
  'disable-breakpad',
  'disable-component-extensions-with-background-pages',
  'disable-hang-monitor',
];

/**
 * The switch that stops Widevine's download and updates (Netflix, Disney+ and other DRM video need it), measured on
 * castLabs Electron 44: with it no CDM installs; disable-background-networking alone does not stop it, so that one
 * stays on and Chromium's other background traffic stays off. Left off only in an Electron that ships Widevine
 * (castLabs, the desktop app); the Linux engine has none and keeps it.
 */
const WIDEVINE_BLOCKERS = new Set(['disable-component-update']);

/** What a webRequest handler answers: cancel, or let through. */
interface BlockAnswer {
  /** True to cancel the request. */
  cancel?: boolean;
}

/**
 * Add Chromium command-line flags to disable telemetry.
 * Call before app.whenReady(). `crashReports` leaves Chromium's crash handler on, and only that: Oya's own error
 * reporting (main/app/sentry.ts) needs it to write a dump when the app crashes. It still sends nothing to Google.
 * `widevine` leaves the component updater on, so the Widevine module can install (see WIDEVINE_BLOCKERS).
 */
export function applyTelemetryFlags(app: Pick<App, 'commandLine'>, crashReports = false, widevine = false): void {
  app.commandLine.appendSwitch('disable-features', DISABLED_FEATURES.join(','));
  for (const name of TELEMETRY_SWITCHES) if (keeps(name, crashReports, widevine)) app.commandLine.appendSwitch(name);
}

/** Whether telemetry switch `name` is applied, given what the app leaves on. */
function keeps(name: string, crashReports: boolean, widevine: boolean): boolean {
  if (crashReports && name === 'disable-breakpad') return false;
  return !(widevine && WIDEVINE_BLOCKERS.has(name));
}

/** The webRequest answer for one URL: cancel a telemetry host, let everything else through. */
function blockDecision(rawUrl: string): BlockAnswer {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'file:' || url.protocol === 'devtools:') return {};
    const hostname = url.hostname;
    if (BLOCKED_DOMAINS.some((d) => hostname === d || hostname.endsWith('.' + d))) return { cancel: true };
  } catch {
    // An unparsable URL is not a telemetry host.
  }
  return {};
}

/**
 * Block known telemetry domains via webRequest.
 * Safe to call multiple times, clears previous handler first.
 */
export function applyDomainBlocking(ses: Pick<Session, 'webRequest'>): void {
  ses.webRequest.onBeforeRequest(null);
  ses.webRequest.onBeforeRequest((details, callback) => callback(blockDecision(details.url)));
}
