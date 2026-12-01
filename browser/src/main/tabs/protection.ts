/** Native session protection for tabs, frames, popups and every worker, before website execution. */
import { desktopRuntime } from '../app/runtime.ts';
import type { BrowserWindow, Session } from 'electron';
import { cpus } from 'node:os';
import type { AppServices } from '../app/services.ts';
import { buildInjectionScript, buildWorkerScript } from '../../../anonymity/inject.js';
import { normalizeProxy, type ProxyConfig } from '../../anonymity/proxy.ts';
import { personaIdentity, hintHeaders } from '../identity/identity.ts';
import { ClientHints } from '../identity/client-hints.ts';
import { SIGN_IN_TAKEOVER } from '../shell/takeover-prompt.ts';
import {
  isNativeEngine,
  NativeSessionProtection,
  nativePolicyForPersona,
  nativePolicyForHost,
  type ProtectedSession,
  type PreScriptPolicy,
  type NativePolicy,
} from '../native-policy/index.ts';
import type { TabView } from './types.ts';
/** Services needed to derive one complete immutable session policy. */
type Deps = Pick<
  AppServices,
  | 'persona'
  | 'config'
  | 'world'
  | 'shield'
  | 'tabs'
  | 'dialogs'
  | 'governance'
  | 'nativeBrowsing'
  | 'electron'
  | 'agentTab'
>;
/** A persona's optional outbound proxy. */
interface ProxyProfile {
  /** Explicit persona proxy, superseded by governance. */
  proxy?: ProxyConfig | null;
}
/** Resolve the same normalized outbound proxy used by session networking. */
export function exitProxy(profile: ProxyProfile | null | undefined, governed: ProxyConfig | null | undefined) {
  const proxy = normalizeProxy(governed || profile?.proxy);
  return proxy?.host ? { ...proxy, host: proxy.host } : null;
}
/** Native passkeys and consent remain browser-owned; direct unmanaged ICE stays native. */
const NATIVE_INJECTION = {
  noPasskeyDialog: false,
  noRoamingPasskeyDialog: false,
  noPermissionPrompt: true,
  nativeWebRTC: false,
};
/**
 * Stock Electron on macOS answers Touch ID passkeys but has no dialog for a security key or a
 * phone, so such a request hung and blocked every later one on the page. Windows Hello brings its
 * own dialog, and the patched engine its own.
 */
const STOCK_LACKS_ROAMING_PASSKEY_DIALOG = process.platform === 'darwin';
/** The desktop behaviour every session's page source gets. */
type NativeInjection = typeof NATIVE_INJECTION;
/** Host-only startup identity before an authenticated persona is available. */
function initialNativeProfile(session: Session) {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;
  const navigator = {
    platform: personaIdentity(null, session.getUserAgent()).override.platform,
    hardwareConcurrency: cpus().length,
    languages: [locale],
  };
  return { navigator, locale, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
/**
 * The injection options, and on stock Electron the policy's user-agent metadata: its page says only "Chromium" in
 * navigator.userAgentData (sites such as Webex then treat it as an unsupported browser), so the page source says
 * what Chrome says. The patched engine sets it natively, so its page source never carries it.
 */
interface Injection extends NativeInjection {
  /** What navigator.userAgentData says, on stock Electron only. */
  userAgentMetadata?: NativePolicy['userAgentMetadata'];
}
/** Semantic inputs shared by the document and worker source builders. */
interface NativeSourceInput {
  /** Protected persona, absent before authentication. */
  profile: object | null;
  /** Browser-owned desktop behavior. */
  injection: Injection;
  /** Native engine-consistent user agent. */
  userAgent: string;
}
/** Reconnect cache for unchanged semantic script inputs. */
interface ProtectionSources {
  /** Stable serialized identity and desktop policy. */
  key: string;
  /** Exact native sources, including their generated mask keys. */
  scripts: PreScriptPolicy;
}
/** Original source builders run once for an unchanged session identity. */
function buildNativeSources(profile: object | null, injection: Injection, userAgent: string): PreScriptPolicy {
  return {
    page: buildInjectionScript(profile, injection),
    worker: profile ? buildWorkerScript(profile, { ...injection, userAgent }) : '',
  };
}
/** Install the exact original persona scripts through native engine pre-script hooks. */
export class Protection {
  /** Application-owned policy inputs and surface services. */
  private readonly deps: Deps;
  /** Exact session ownership prevents use of incomplete or changed policies. */
  private readonly sessions = new NativeSessionProtection();
  /** Reuse exact randomized mask sources for identical session policy on reconnect. */
  private readonly sources = new WeakMap<Session, ProtectionSources>();
  /** Stock-engine (desktop) sessions and the page source their tab preload runs; workers stay uncovered. */
  private readonly stock = new WeakMap<Session, string>();
  /** Share one owner across all application surfaces. */
  constructor(deps: Deps) {
    this.deps = deps;
  }
  /** The persona retains existing desktop screen, canvas and egress-timezone semantics. */
  private profileForSession(session: Session) {
    const active = this.deps.persona.active;
    if (!active) return initialNativeProfile(session);
    const proxy = exitProxy(active, this.deps.governance.configuration?.proxy);
    const timezone = proxy
      ? this.deps.persona.exitZone || active.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const desktop = desktopRuntime(this.deps.config);
    return { ...active, timezone, ...(desktop ? { screen: null, canvas: { ...active.canvas, noiseSeed: null } } : {}) };
  }
  /** Must finish before tab constructors, startup workers or private contexts create renderers. */
  configureSession(session: Session): void {
    const profile = this.profileForSession(session);
    const builder = this.deps.persona.active ? nativePolicyForPersona : nativePolicyForHost;
    const policy = builder(profile, session.getUserAgent());
    const input = { profile: this.deps.persona.active ? profile : null, injection: this.injectionFor(session, policy) };
    const sources = this.sessionSources(session, { ...input, userAgent: policy.userAgent });
    if (isNativeEngine(session)) this.sessions.configure(session as ProtectedSession, policy, sources);
    else this.configureStock(session, policy, sources.page);
  }
  /** The session's injection, with the policy's user-agent metadata on stock Electron (see Injection). */
  private injectionFor(session: Session, policy: NativePolicy): Injection {
    const injection = this.injection(session);
    return isNativeEngine(session) ? injection : { ...injection, userAgentMetadata: policy.userAgentMetadata };
  }
  /** Unmanaged, unproxied browsers keep native WebRTC; anything with an egress rule masks it. Stock macOS dismisses roaming passkey requests. */
  private injection(session: Session): typeof NATIVE_INJECTION {
    const nativeWebRTC = !this.deps.governance.configuration && !exitProxy(this.deps.persona.active, null);
    const noRoamingPasskeyDialog = STOCK_LACKS_ROAMING_PASSKEY_DIALOG && !isNativeEngine(session);
    return { ...NATIVE_INJECTION, nativeWebRTC, noRoamingPasskeyDialog };
  }
  /**
   * Stock Electron: the user agent through its own API, Chrome's client-hint headers (Electron sends none) through
   * webRequest, and the page source through the tab preload.
   */
  private configureStock(session: Session, policy: NativePolicy, page: string): void {
    session.setUserAgent(policy.userAgent, policy.languages.join(','));
    new ClientHints(hintHeaders(policy.userAgentMetadata)).install(session);
    // Cross-origin iframe renderers read the app-wide fallback, not the session's; one persona per process.
    this.deps.electron.app.userAgentFallback = policy.userAgent;
    this.stock.set(session, page);
  }
  /** What the tab preload runs in the main world; empty when the engine installs it natively. */
  stockSource(session: Session): string {
    return this.stock.get(session) ?? '';
  }
  /** Build once per semantic identity; randomized masking must not resemble a policy change. */
  private sessionSources(session: Session, input: NativeSourceInput): PreScriptPolicy {
    const { profile, injection, userAgent } = input;
    const key = JSON.stringify({ profile, injection, userAgent });
    const cached = this.sources.get(session);
    if (cached?.key === key) return cached.scripts;
    const scripts = buildNativeSources(profile, injection, userAgent);
    this.sources.set(session, { key, scripts });
    return scripts;
  }

  /** Require a completely protected exact partition before creating or exposing a surface. */
  assertSession(session: Session): void {
    if (this.stock.has(session)) return;
    this.sessions.assertConfigured(session as ProtectedSession);
  }
  /** Retain the public method name while all protection is now session-native. */
  async setupTabCDP(view: TabView): Promise<boolean> {
    try {
      this.assertSession(view.webContents.session);
      this.deps.dialogs.watch(view.webContents);
      return !view.webContents.isDestroyed();
    } catch (error) {
      console.error('[anonymity] native tab protection failed:', error);
      return false;
    }
  }
  /** A retry never removes immutable session protection or touches a debugger. */
  resetTabCDP(view: TabView): void {
    if (view.oyaAttempt) view.oyaAttempt.live = false;
    view.oyaConfigured = false;
  }
  /** Popups inherit native protection before their first script; adoption verifies exact ownership. */
  protectPopup(childWindow: BrowserWindow): void {
    try {
      this.assertSession(childWindow.webContents.session);
      this.adoptPopup(childWindow);
    } catch (error) {
      childWindow.destroy();
      console.error('[anonymity] native popup protection failed; closed surface:', error);
    }
  }
  /**
   * A protected popup joins the shield and the dialog watch. Under the agent the person is
   * offered control: only they can answer a passkey or a code, and a fenced window would
   * otherwise sit there unexplained.
   */
  private adoptPopup(childWindow: BrowserWindow): void {
    // ponytail: the popup is the person's when their window shows another tab than the agent's; an opener lookup if that misjudges.
    const own = this.deps.agentTab.scoped() && this.deps.agentTab.humanMay(this.deps.tabs.activeTabId);
    this.deps.shield.adoptPopup(childWindow, own);
    if (!own) void this.deps.shield.takeover.request(SIGN_IN_TAKEOVER);
    this.deps.dialogs.watch(childWindow.webContents);
  }
  /** The analyzer runs only in its native isolated world. */
  async injectScripts(view?: TabView | null, eager = false): Promise<void> {
    if (eager) return;
    view ||= this.deps.tabs.getActiveView();
    if (!view) return;
    await this.deps.world.ensure(view);
  }
}
