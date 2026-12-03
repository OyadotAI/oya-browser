/**
 * REST API: mounts the resource routers under /api.
 */

import { assistants } from '../modules/assistants/index.ts';
import { Router } from 'express';
import { registry } from '../modules/browsers/registry.ts';
import '../modules/browsers/live-view.ts';
import { metrics } from '../platform/metrics.ts';
import { Status } from '../platform/http-status.ts';
import { HttpError, sendError } from '../platform/errors.ts';
import { API_DESCRIBED, STATUS_CLASS_SIZE } from './constants.ts';
import * as siteLogin from '../modules/challenges/login.ts';
import { slackRouter } from '../modules/slack/service.ts';
import { forwardHttp } from '../modules/control/cluster.ts';
import { projectAccountRouter, transferRoutes } from '../modules/control/membership.ts';
import { connectedAccounts } from '../modules/config/service.ts';
import { ownerChanged } from './owner-changes.ts';
import { connectRouter } from '../mcp/oauth/index.ts';
import { controlRouter } from '../modules/control/routes.ts';
import { router as authRoutes } from '../modules/auth/routes.ts';
import { router as agentSignupRoutes } from '../modules/auth/agent-routes.ts';
import { router as fleetRoutes } from '../modules/fleet/routes.ts';
import { router as browsersRoutes } from '../modules/browsers/routes.ts';
import { personaRoutes } from '../modules/personas/routes.ts';
import { personaGroupRoutes } from '../modules/personas/group-routes.ts';
import { container } from './container.ts';
import { marketplaceRoutes, marketplaceConfig } from '../modules/marketplace/index.ts';
import { consoleUrl } from '../modules/slack/service.ts';
import { accountRoutes } from '../modules/erasure/index.ts';
import { router as pairingRoutes } from '../modules/pairing/routes.ts';
import { router as proxiesRoutes } from '../modules/proxies/routes.ts';
import { router as gatewayRoutes } from '../modules/gateway/routes.ts';
import { router as configRoutes } from '../modules/config/routes.ts';
import { requestLlmMiddleware } from '../modules/config/request-llm.ts';
import { laneMiddleware } from '../modules/browsers/connection/lane.ts';
import { router as runsRoutes } from '../modules/playbooks/routes.ts';
import { router as translateRoutes } from '../modules/translate/index.ts';
import { router as routinesRoutes } from '../modules/routines/routes.ts';
import { router as poolRoutes } from '../modules/browsers/pool-routes.ts';
import { billingRoutes, hosted } from '../modules/billing/index.ts';
import { whoamiRoutes } from '../modules/auth/whoami.ts';
import { router as pingRoutes } from '../modules/telemetry/ping-routes.ts';
import { router as keelPingRoutes } from '../modules/telemetry/keel-routes.ts';
import { router as adminRoutes, adminTransferRoutes } from '../modules/admin/index.ts';

// Imported by control/routes.js, control/worker.js and the tests.
export { MAX_FILE_BYTES, validData } from './http.ts';
export { startBrowser, stopBrowser } from '../modules/browsers/routes.ts';

/**
 * caseSensitive: Express matches routes case-insensitively by default, but the
 * role guards in authMiddleware test req.path, which keeps the client's
 * casing. `GET /api/Pool/Cookies` would otherwise route to the handler while
 * slipping past the guard that names `/pool/cookies`.
 */
export const router = Router({ caseSensitive: true });

/** Requests for a browser another replica owns are forwarded to that replica. */
router.use(forwardHttp);
/** /control, control-plane sessions, members, credentials, webhooks and audit. */
router.use('/control', controlRouter);
/** /slack, Slack alert installation and settings. */
router.use('/slack', slackRouter);
/** What a transfer reads from billing, config and the owner caches. */
const TRANSFER_DEPS = {
  /** A person's plan where this server has plans, else null. */
  planOf: async (userId: string) => (hosted() ? container.billing.subscriptions.plan(userId) : null),
  /** The outside accounts a project's key has connected, by name. */
  connected: (key: string) => connectedAccounts(key),
  /** Drops every replica's cached owner of a project. */
  ownerChanged,
};
/** Handing a project to another account; ahead of the account router, which would otherwise claim /:id. */
router.use('/auth/projects', transferRoutes(TRANSFER_DEPS));
/** /auth/projects, the signed-in account's projects: list, join, rename, delete, keys. */
router.use('/auth/projects', projectAccountRouter);
/** /auth/connect, the signed-in person allows or turns down an app connecting over OAuth (claude.ai). */
router.use('/auth/connect', connectRouter);
/** /auth/me DELETE, the signed-in person deletes their account; GET /auth/me falls through to the auth routes. */
router.use('/auth/me', accountRoutes(container.erasure));

/**
 * HTTP metrics. Labelled by the route pattern, never the concrete path, at
 * this fleet size /browsers/:id/command must not become one series per browser.
 */
router.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => recordRequest(req, res, started));
  next();
});

/** Count a finished request and its duration under its route label and status class. */
function recordRequest(req, res, started) {
  const route = routeLabel(req);
  metrics.httpRequests.inc({ route, status: `${Math.floor(res.statusCode / STATUS_CLASS_SIZE)}xx` });
  metrics.httpDuration.observe({ route }, Date.now() - started);
}

/** The route pattern, or the path with ids and tokens folded to placeholders. */
function routeLabel(req) {
  return (req.route?.path || req.path)
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id')
    .replace(/\/[A-Za-z0-9_-]{24,}/g, '/:token');
}

/** A model the caller picked for this request (`new Oya({ model })`), kept with the request's work and never saved. */
router.use(requestLlmMiddleware);

/** The lane the caller named (X-Oya-Agent), kept with the request's work so a desktop gives it one tab. */
router.use(laneMiddleware);

// Sign-in attempts are counted per browser so a wrong password cannot be typed
// until the account locks. A browser that is gone cannot lock anything, and
// keeping its tally would refuse a later browser that reused the id.
registry.on('browser:disconnected', ({ id }) => siteLogin.forget(id));

/** Resources. Mounted without a prefix so req.path, which the role guards read, is unchanged. Auth: sign-in, account and API keys. */
router.use(authRoutes);
/** AWS purchase registration uses account sessions and remains distinct from paid activation. */
router.use(marketplaceRoutes(container.marketplace, () => marketplaceConfig(consoleUrl())));
/** Who the calling credential is signed in as, with the plan where this server has plans. */
router.use(whoamiRoutes(async (userId) => (hosted() ? container.billing.subscriptions.plan(userId) : null)));
/** Agent self-signup: an AI agent gets its own key, no person needed. */
router.use(agentSignupRoutes);
/** Health, metrics, usage, audit and fleet operations. */
router.use(fleetRoutes);
/** Browser lifecycle, commands, live view and providers. */
router.use(browsersRoutes);
/** Personas and their credentials, MFA and proxy. */
router.use(personaRoutes(container.personas));
/** Persona groups: named sets of personas a browser start can name instead of one. */
router.use(personaGroupRoutes(container.groups));
/** Desktop app pairing codes. */
router.use(pairingRoutes);
/** Saved proxies. */
router.use(proxiesRoutes);
/** CDP gateway providers, profiles, sessions and recordings. */
router.use(gatewayRoutes);
/** Settings for the calling key, and the server-wide runtime config. */
router.use(configRoutes);
/** Playbooks and runs. */
router.use(runsRoutes);
/** Page translation for the desktop browser. */
router.use(translateRoutes);
/** Routines: the project's scheduled prompts, which its desktop apps run. */
router.use(routinesRoutes);
/** Managed assistants and their inbound messaging channels. */
router.use(assistants);
/** The shared browser pool and its cookies. */
router.use(poolRoutes);
/** The signed-in person's plan: see it, subscribe, manage it. */
router.use(billingRoutes(container.billing));
/** Self-hosted servers' daily ping, received on the hosted deployment. */
router.use(pingRoutes);
/** Keel's anonymous daily step reports, received on the hosted deployment. */
router.use(keelPingRoutes);
/** The admin page: overview, a person by email, licenses. Company accounts only. */
router.use(adminRoutes);
/** POST /admin/projects/:id/transfer, an admin moves a project for support; built with the owner-cache broadcast. */
router.use(adminTransferRoutes(ownerChanged));

/**
 * A path under /api that no route claims: said as a 404 in the API's own shape,
 * not the console's HTML. Some tests mount this router at the root, and the
 * cluster forwarder may hand on a bare path, so only a request that was really
 * asked for under /api is answered here; anything else goes on to the next handler.
 */
router.use((req, res, next) => {
  if (!underApi(req.originalUrl)) return next();
  sendError(
    res,
    new HttpError(Status.NOT_FOUND, `No route for ${req.method} ${req.originalUrl}. ${API_DESCRIBED}`),
    req,
  );
});

/** Whether the request was for /api itself or something beneath it. */
const underApi = (url = '') => url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');

/** Errors become JSON in one shape; an HttpError speaks for itself, anything else is a 500 under a reference. */
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  sendError(res, err, req);
});
