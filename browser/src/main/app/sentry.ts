/**
 * Error and crash reporting from the desktop to Sentry, so a failure on someone's machine (an import that broke in a
 * demo) reaches us with its real cause. Off unless the build was given a DSN, so an open-source or self-hosted build
 * sends nothing, and always off in a governed browser, whose operator decides what leaves it.
 *
 * Only the shell reports. The SDK's renderer side is injected into the default session, which only the shell and the
 * control shield use; web pages live in their own partitions and never see it. The integrations are an allow-list:
 * the defaults attach a debugger to renderers (no internal CDP), read console lines, and record every request.
 */
import type { Session } from 'electron';
import type * as SentryMain from '@sentry/electron/main';
import { scrub } from './sentry-scrub.ts';
import { REPORT_FLUSH_MS } from './constants.ts';

/**
 * The integrations that run, by the SDK's names: native crashes, uncaught errors and their context, and nothing that
 * watches pages, reads the console or records requests.
 */
const INTEGRATIONS = [
  'sentryMinidumpIntegration',
  'onUncaughtExceptionIntegration',
  'onUnhandledRejectionIntegration',
  'electronContextIntegration',
  'childProcessIntegration',
  'mainProcessSessionIntegration',
  'preloadInjectionIntegration',
  'linkedErrorsIntegration',
  'dedupeIntegration',
  'normalizePathsIntegration',
  'functionToStringIntegration',
] as const;

/** The SDK, passed in: loading it needs a running Electron, which unit tests do not have. */
export type SentrySdk = Pick<
  typeof SentryMain,
  'init' | 'captureException' | 'IPCMode' | (typeof INTEGRATIONS)[number]
>;

/** The options init() takes. */
type SentryOptions = Parameters<SentrySdk['init']>[0];

/** What reporting starts from. */
export interface ReportingSetup {
  /** The DSN baked into this build; empty when the build has none. */
  dsn: string;
  /** The environment, read for OYA_GOVERNANCE. */
  env: NodeJS.ProcessEnv;
  /** The app's version, so an event names the release it came from. */
  release: string;
  /** The default session, the only one the SDK's renderer side goes into. */
  shellSession: () => Session;
}

/** The started SDK, or null while reporting is off. */
let started: SentrySdk | null = null;

/** Whether this build may report at all: it has a DSN and nobody governs it. */
export const reportingAllowed = (setup: Pick<ReportingSetup, 'dsn' | 'env'>): boolean =>
  !!setup.dsn && !setup.env.OYA_GOVERNANCE;

/** Sentry 11 collects headers, cookies, bodies, AI prompts and local variables by default; none of it leaves. */
const PRIVACY: SentryOptions = {
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  },
  beforeSend: scrub,
  beforeBreadcrumb: () => null,
};

/** A fatal error waits briefly for its report, and the app's own uncaught-error handler stays in charge after it. */
const FATAL: SentryOptions = { shutdownTimeout: REPORT_FLUSH_MS, onFatalError: () => {} };

/**
 * How the SDK reaches the shell. Classic IPC registers no privileged scheme, so the shell's CSP stays as it is, and
 * only the default session (the shell's) gets the SDK's preload. onFatalError keeps the app's own uncaught-error
 * handler in charge: without it the SDK shows a modal box for every swallowed error.
 */
function wiring(sdk: SentrySdk, setup: ReportingSetup): SentryOptions {
  return {
    defaultIntegrations: false,
    integrations: INTEGRATIONS.map((name) => sdk[name]()),
    ipcMode: sdk.IPCMode.Classic,
    getSessions: () => [setup.shellSession()],
    getRendererName: (contents) => (contents.session === setup.shellSession() ? 'shell' : undefined),
    ...FATAL,
  };
}

/** The SDK's options: this build's DSN and release, the privacy rules, and the wiring. */
export function sentryOptions(sdk: SentrySdk, setup: ReportingSetup): SentryOptions {
  return { dsn: setup.dsn, release: setup.release, environment: 'desktop', ...PRIVACY, ...wiring(sdk, setup) };
}

/** Starts reporting when this build may; returns whether it did. Call before the app is ready. */
export function startSentry(sdk: SentrySdk, setup: ReportingSetup): boolean {
  started = reportingAllowed(setup) ? sdk : null;
  started?.init(sentryOptions(sdk, setup));
  return started !== null;
}

/**
 * Reports a failure the app handled, with its real cause, under `tags` that say where it happened (area, source
 * browser). A no-op while reporting is off. The person still sees the friendly message; this is the one we read.
 */
export function reportError(error: unknown, tags: Record<string, string>): void {
  started?.captureException(error, { tags });
}

/** Whether reporting is on: native crash dumps need Chromium's crash handler left enabled. */
export const reporting = (): boolean => started !== null;
