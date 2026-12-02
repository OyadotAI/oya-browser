/**
 * Project membership: the signed-in user's own project list and invitations (mounted at /auth/projects),
 * plus the invite and remove actions the project's control routes call.
 */
import { Router } from 'express';
import { userAuthMiddleware } from '../auth/service.ts';
import { control, fault } from './service.ts';
import { Status } from '../../platform/http-status.ts';
import { consume } from '../../platform/limits.ts';
import { AUTO_NAME, listProjects, joinProject, consoleAccess, projectAccess, roleIn } from './http/projects.ts';
import { inviteMember, removeMember } from './http/members.ts';
import {
  acceptTransfer,
  cancelTransfer,
  offerTransfer,
  previewTransfer,
  type TransferDeps,
} from './http/project-transfer.ts';

export { AUTO_NAME, inviteMember, removeMember, projectAccess, roleIn };
export { adminProjects, type AdminProject } from './http/projects.ts';
export { forceTransfer, type Recipient, type Move } from './http/project-transfer.ts';

/** Routes for a signed-in user's projects, keyed by user rather than API key. */
export const projectAccountRouter = Router();
/** Every route here needs a signed-in user. */
projectAccountRouter.use(userAuthMiddleware);

/** GET /auth/projects, projects the user owns or has joined, with their role in each. */
projectAccountRouter.get('/', async (req, res) => res.json(await listProjects(req.user.id)));

/** POST /auth/projects/join, redeem a one-time invitation code and become a member with its role. */
projectAccountRouter.post('/join', async (req, res) => res.json(await joinProject(req.user.id, req.body?.code)));

/**
 * Answers 429 once this person has asked for this project's console too often; true when it answered.
 * 429, not 403 or 410: the console renews only on "access gone", so a tab caught looping stops here.
 */
function accessLimited(req, res) {
  const limit = consume('consoleAccess', `${req.user.id}:${req.params.id}`);
  if (limit.allowed) return false;
  res.set('Retry-After', String(limit.retryAfter));
  res.status(Status.TOO_MANY_REQUESTS).json({ error: 'Too many console sign-ins for this project, try again shortly' });
  return true;
}

/** POST /auth/projects/:id/access, a one-hour console credential for a project the user owns or belongs to. */
projectAccountRouter.post('/:id/access', async (req, res) => {
  if (accessLimited(req, res)) return;
  const label = req.impersonatedBy && `Console access (Login as by ${req.impersonatedBy})`;
  res.json(await consoleAccess(req.user.id, req.params.id, label));
});

/** PATCH /auth/projects/:id, rename a project; owner only. */
projectAccountRouter.patch('/:id', async (req, res) => {
  res.json(await control().updateOwnedProject(req.user.id, req.params.id, { name: req.body?.name }));
});

/** DELETE /auth/projects/:id, delete a project the user owns; refused while browsers run unless stopBrowsers is true. */
projectAccountRouter.delete('/:id', async (req, res) => {
  res.json(
    await control().updateOwnedProject(req.user.id, req.params.id, {
      remove: true,
      stopBrowsers: req.body?.stopBrowsers === true,
    }),
  );
});

/** POST /auth/projects/:id/key, the project's API key; owner only, never cached. */
projectAccountRouter.post('/:id/key', async (req, res) => {
  const p = await control().store.get('project', req.params.id);
  if (!p || p.deletedAt || p.ownerUser !== req.user.id) throw fault('not_found', 'Project not found', Status.NOT_FOUND);
  res.set('Cache-Control', 'no-store');
  res.json({ key: control().projectKey(p) });
});

/**
 * Refuses a transfer made through an operator's "Login as": handing a project
 * away, or taking one on, is the account holder's own decision, as deleting the
 * account is.
 */
function refuseImpersonated(req, _res, next) {
  if (!req.impersonatedBy) return next();
  next(fault('impersonated', 'A project cannot be transferred while signed in as someone else.', Status.FORBIDDEN));
}

/**
 * Routes for handing a project to another account, mounted at /auth/projects
 * ahead of the account router. Each route signs the user in itself, so the
 * other /auth/projects routes are not signed in twice. Errors go to the API's
 * own handler, which keeps their code and Retry-After.
 */
export function transferRoutes(deps: TransferDeps) {
  const router = Router();
  for (const [method, path, handle] of TRANSFER_ROUTES)
    router[method](path, userAuthMiddleware, refuseImpersonated, async (req, res) =>
      res.set('Cache-Control', 'no-store').json(await handle(deps, req)),
    );
  return router;
}

/** A transfer route: its method, path under /auth/projects, and what it answers. */
type TransferRoute = ['post' | 'delete', string, (deps: TransferDeps, req) => Promise<unknown>];

/** The transfer routes. Codes travel in the body, never the URL, so they stay out of access logs. */
const TRANSFER_ROUTES: TransferRoute[] = [
  // POST /:id/transfer, owner only: a one-time code { code, expiresAt, connected }, replacing any pending one.
  ['post', '/:id/transfer', (deps, req) => offerTransfer(deps, req.user.id, req.params.id)],
  // DELETE /:id/transfer, owner only: cancels the pending code.
  ['delete', '/:id/transfer', (_deps, req) => cancelTransfer(req.user.id, req.params.id)],
  // POST /transfer/preview { code }: what accepting would take on.
  ['post', '/transfer/preview', (deps, req) => previewTransfer(deps, req.user.id, req.body?.code)],
  // POST /transfer/accept { code }: the caller becomes the owner; answers { project, name }.
  ['post', '/transfer/accept', (deps, req) => acceptTransfer(deps, req.user.id, req.body?.code)],
];

/** Errors become JSON with the fault's status and code (503 when it has none). */
projectAccountRouter.use((e, req, res, _next) =>
  res
    .status(e.status || Status.UNAVAILABLE)
    .json({ error: e.message, code: e.code, ...(e.active ? { active: e.active } : {}) }),
);
