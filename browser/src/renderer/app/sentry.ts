/**
 * The shell page's error reporting: an error thrown in the shell's own UI goes to the main process, which scrubs it
 * and sends it to Sentry (main/app/sentry.ts). Nothing goes straight to the network from here, so the page's CSP is
 * unchanged. Off in a build without a DSN. Breadcrumbs stay home: clicks and console lines carry what the person did.
 */
import { init, globalHandlersIntegration, linkedErrorsIntegration, dedupeIntegration } from '@sentry/electron/renderer';

/** The DSN this build reports to; empty, and so off, in a build without one. */
declare const __OYA_SENTRY_DSN__: string;

/** The bridge the main process's SDK puts on the shell when it reports; absent when it does not (a governed browser). */
const bridged = (): boolean => '__SENTRY_IPC__' in window;

/** Starts reporting the shell's uncaught errors when this build reports and the main process is listening. */
export function startShellReporting(): void {
  if (!__OYA_SENTRY_DSN__ || !bridged()) return;
  init({
    defaultIntegrations: false,
    integrations: [globalHandlersIntegration(), linkedErrorsIntegration(), dedupeIntegration()],
    beforeBreadcrumb: () => null,
  });
}
