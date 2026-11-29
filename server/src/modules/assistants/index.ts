/** Project-authenticated API for assistant definitions, SDK conversations and isolated dashboard tests. */
import { Router } from 'express';
import { getKey } from '../../app/http.ts';
import { HttpError } from '../../platform/errors.ts';
import { Status } from '../../platform/http-status.ts';
import { authMiddleware } from '../auth/service.ts';
import { control } from '../control/service.ts';
import { calendarConfig } from './calendar/provider.ts';
import { calendarConsent } from './calendar/routes.ts';
import { listSkills, createSkill } from './skills.ts';
import { enabled } from './constants.ts';
import { connect, disconnect, status } from './whatsapp/index.ts';
import { receive, rotate } from './webhook.ts';
import { choices, validatePin } from './choices.ts';
import { create, list, change, remove, owned, changeModel } from './records.ts';
import { submit, message, forgetContact } from './inbox.ts';
export { startAssistants, stopAssistants } from './worker.ts';

/** Every resource uses the same project identity as the control plane. */
export const assistants = Router({ caseSensitive: true });
assistants.use('/assistants', (_req, _res, next) => (enabled() ? next() : next('router')));
assistants.use(calendarConsent);
/** Deny browser and read-only credentials access to private conversations. */
async function projectModel(req, overview = false) {
  if (req.principal.sessionId || (!overview && req.principal.role === 'viewer') || req.principal.role === 'browser')
    throw new HttpError(Status.FORBIDDEN, 'Operator permission required');
  return control().project(getKey(req));
}
/** Only the project identifier is needed for message and device operations. */
const project = async (req) => (await projectModel(req)).id;
assistants.get('/assistants', authMiddleware, async (req, res) => {
  const { id, settings } = await projectModel(req, true);
  const modelChoices = choices(getKey(req), settings, req.principal.role === 'administrator');
  const [assistants, skills] = await Promise.all([list(id), listSkills(id)]);
  const readOnly = req.principal.role === 'viewer';
  res.json({ assistants, skills, modelChoices, calendarConfigured: !!calendarConfig(), readOnly });
});
/** Add reusable private instructions without changing any assistant's assignments. */
assistants.post('/assistants/skills', authMiddleware, async (req, res) =>
  res.status(Status.CREATED).json(await createSkill(await project(req), req.body)),
);
assistants.post('/assistants', authMiddleware, async (req, res) => {
  const { id, settings } = await projectModel(req);
  res.status(Status.CREATED).json(await create(id, validated(req, settings)));
});
assistants.put('/assistants/:id', authMiddleware, async (req, res) => {
  const { id, settings } = await projectModel(req);
  res.json(await change(id, req.params.id, validated(req, settings)));
});
/** Persist the model override without replacing instructions or any channel binding. */
assistants.patch('/assistants/:id/model', authMiddleware, async (req, res) => {
  const { id, settings } = await projectModel(req);
  if (!req.body || !Object.hasOwn(req.body, 'model')) throw new HttpError(Status.BAD_REQUEST, 'Model is required');
  res.json(await changeModel(id, req.params.id, validatePin(getKey(req), req.body.model, settings)));
});
/** Existing SDK callers may omit the pin and continue to edit instructions alone. */
function validated(req, settings) {
  const body = req.body || {};
  return Object.hasOwn(body, 'model') ? { ...body, model: validatePin(getKey(req), body.model, settings) } : body;
}
assistants.delete('/assistants/:id', authMiddleware, async (req, res) => {
  await remove(await project(req), req.params.id);
  res.sendStatus(Status.NO_CONTENT);
});
for (const [path, channel] of [
  ['messages', 'sdk'],
  ['test-messages', 'test'],
]) {
  assistants.post('/assistants/:id/' + path, authMiddleware, async (req, res) => {
    res.status(Status.ACCEPTED).json(await submit(await project(req), req.params.id, channel, req.body));
  });
}
assistants.get('/assistants/:id/messages/:message', authMiddleware, async (req, res) =>
  res.json(await message(await project(req), req.params.id, req.params.message)),
);
assistants.delete('/assistants/:id/contacts/:contact', authMiddleware, async (req, res) => {
  await forgetContact(await project(req), req.params.id, 'sdk', req.params.contact);
  res.sendStatus(Status.NO_CONTENT);
});
/** Rotate only as the project's administrator. */
assistants.post('/assistants/:id/inbound-key', authMiddleware, async (req, res) => {
  const scope = await project(req);
  if (req.principal.role !== 'administrator')
    throw new HttpError(Status.FORBIDDEN, 'Administrator permission required');
  res.set('Cache-Control', 'no-store').json(await rotate(scope, req.params.id));
});
/** Each builder gateway signs an assistant-scoped, time-bounded envelope. */
assistants.post('/assistants/:id/inbound', async (req, res) => {
  const timestamp = req.get('Oya-Timestamp') || '';
  res.status(Status.ACCEPTED).json(await receive(req.params.id, req.body, timestamp, req.get('Oya-Signature') || ''));
});

/** Only project administrators may handle device pairing material. */
async function administrator(req) {
  const scope = await project(req);
  if (req.principal.role !== 'administrator')
    throw new HttpError(Status.FORBIDDEN, 'Administrator permission required');
  return scope;
}
/** Start a direct linked-device session. */
assistants.post('/assistants/:id/whatsapp', authMiddleware, async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await connect(await administrator(req), req.params.id));
});
/** Poll readiness and the current scannable pairing payload. */
assistants.get('/assistants/:id/whatsapp', authMiddleware, async (req, res) => {
  const scope = await project(req),
    store = control().store;
  await owned(store, 'assistant', scope, req.params.id);
  const row = await store.get('assistant_device', req.params.id);
  const admin = req.principal.role === 'administrator';
  res.set('Cache-Control', 'no-store').json({ ...status(row, admin), canPair: admin });
});
/** Disconnect the socket and forget its stored protocol keys. */
assistants.delete('/assistants/:id/whatsapp', authMiddleware, async (req, res) => {
  await disconnect(await administrator(req), req.params.id);
  res.sendStatus(Status.NO_CONTENT);
});
