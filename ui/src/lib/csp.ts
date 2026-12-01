/**
 * Content-Security-Policy, with a per-request nonce.
 *
 * The console holds an administrator credential for a browser fleet, so the
 * cost of any XSS here is the fleet. `script-src 'self' 'nonce-…'` is the
 * directive that actually raises that cost: an injected `<script>` has no
 * nonce, and neither does an injected `onclick`. It has to be set in the proxy
 * rather than in next.config.ts because the nonce changes per request, and the
 * two inline scripts in app/layout.tsx read it back from this header.
 *
 * `connect-src` has to be computed too: NEXT_PUBLIC_API_URL may point at a
 * different origin than the console, and hard-coding 'self' would silently
 * break every request in that topology. POSTHOG_HOST joins it only when the
 * operator set one, RB2B's hosts only with RB2B_ID, and Sentry's ingest host
 * only with SENTRY_DSN, so a console with
 * analytics off can reach nothing extra. RB2B's script itself needs no entry:
 * a script a nonced script adds is trusted under 'strict-dynamic'.
 *
 * `style-src` keeps 'unsafe-inline'. Next.js emits inline <style> for fonts and
 * critical CSS, and there is no style equivalent of the nonce plumbing above
 * that survives streaming. Inline styles are not script execution, and
 * `base-uri`/`object-src`/`form-action` below close the usual ways of turning
 * one into the other.
 */

import { sentryOrigin } from './sentry';

/** Directives before script-src and connect-src, which depend on the request. */
const OPENING = ["default-src 'self'"];

/** Directives between img-src and connect-src. */
const MIDDLE = [
  "media-src 'self' blob:",
  "font-src 'self' data:",
  // The Turnstile captcha on sign-in and sign-up draws its challenge in Cloudflare's iframe;
  // sign-up's sales path books the call in Calendly's.
  'frame-src https://challenges.cloudflare.com https://calendly.com',
];

/** Directives after connect-src. */
const CLOSING = ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'"];

/**
 * Where RB2B's script reports to, observed from a real page (its script builds
 * the API host at runtime). The rest are its visitor lookup (ip-api) and the
 * identity partners it matches visitors through (LiveIntent's liadm.com sends
 * pixels too, so these go in img-src as well); with any of them blocked, RB2B
 * still gets a report but identifies nobody.
 */
const RB2B_HOSTS = [
  'https://app.rb2b.com',
  'https://9xgnrndqve.execute-api.us-west-2.amazonaws.com',
  'https://pro.ip-api.com',
  'https://a.usbrowserspeed.com',
  'https://alocdn.com',
  'https://*.liadm.com',
];

/** Where Meta's pixel sends its events: requests to both, and an image beacon to facebook.com. */
const META_HOSTS = ['https://connect.facebook.net', 'https://www.facebook.com'];

/** Meta's hosts when the operator set a pixel, otherwise none. */
const metaHosts = () => (process.env.META_PIXEL_ID ? META_HOSTS : []);

/** RB2B's hosts when the operator set its account, otherwise none. */
const rb2bHosts = () => (process.env.RB2B_ID ? RB2B_HOSTS : []);

/** Product Hunt's live launch badge image host; kept site-wide in img-src so App Router soft navs to / render it. */
const PRODUCT_HUNT_IMG = 'https://api.producthunt.com';

/** Images: data: for live JPEG frames, blob: for client captures, the live Product Hunt badge, and optional analytics pixels. */
const imageSources = () =>
  ["img-src 'self' data: blob:", PRODUCT_HUNT_IMG, 'https://logos.composio.dev', ...rb2bHosts(), ...metaHosts()].join(
    ' ',
  );

/**
 * Where the page may send requests: itself, the API's origin when elsewhere,
 * PostHog, RB2B, Meta and Sentry when the operator turned them on, and the dev bundler's socket.
 */
function connectSources(dev: boolean): string {
  const api = originOf(process.env.NEXT_PUBLIC_API_URL);
  const hosts = [...posthogOrigins(), ...rb2bHosts(), ...metaHosts(), sentryOrigin()];
  return ["'self'", api, ...hosts, dev ? 'ws:' : null].filter(Boolean).join(' ');
}

/** PostHog's cloud hosts, us.i.posthog.com or eu.i.posthog.com, by region. */
const POSTHOG_CLOUD = /^https:\/\/(us|eu)\.i\.posthog\.com$/;

/**
 * The PostHog host, plus its assets host on PostHog's cloud: posthog-js fetches
 * the project's remote config (session recording, surveys, feature flag
 * settings) from <region>-assets.i.posthog.com, not from the host it sends to.
 */
function posthogOrigins(): (string | null)[] {
  const host = originOf(process.env.POSTHOG_HOST);
  const region = host?.match(POSTHOG_CLOUD)?.[1];
  return [host, region ? `https://${region}-assets.i.posthog.com` : null];
}

/** The origin of a URL the page may send to, or null when the setting is absent or not a URL. */
function originOf(url: string | undefined): string | null {
  return url?.startsWith('http') ? new URL(url).origin : null;
}

/**
 * Scripts that may run. 'unsafe-eval' in development only: the dev bundler
 * needs it, production does not, and shipping it would give most of the nonce back.
 */
function scriptSources(nonce: string, dev: boolean): string {
  return `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`;
}

/** The full policy for one response. */
export function contentSecurityPolicy(nonce: string, dev: boolean): string {
  const head = [...OPENING, scriptSources(nonce, dev), "style-src 'self' 'unsafe-inline'", imageSources()];
  const directives = [...head, ...MIDDLE, `connect-src ${connectSources(dev)}`];
  return [...directives, ...CLOSING].join('; ');
}
