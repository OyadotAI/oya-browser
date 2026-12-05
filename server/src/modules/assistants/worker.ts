/** Recoverable text turn processor. Expired in-flight calls fail closed to avoid duplicate model charges. */
import { splitReaction } from './chat-format.ts';
import { randomUUID } from 'node:crypto';
import { control } from '../control/service.ts';
import {
  REPLY_DRAIN_MS,
  ACTIVE_CONTACTS,
  LIMITS,
  RECEIPT_TTL_MS,
  LEASE_MS,
  RECOVERY_MS,
  enabled,
  FAILED_TURN_REPLY,
} from './constants.ts';
import { pack, unpack, view, resultPayload } from './records.ts';
import { permits, outbox, notifyDevice, typing, startDevices, stopDevices } from './whatsapp/index.ts';
import { dispatch } from './dispatch.ts';
import { recoverLookups } from './browser.ts';
import { calendarIntent, calendarReply, mayRead, recoverCalendars } from './calendar/store.ts';
import { claimSkills } from './skills.ts';
import { snapshot, event, observe, runtimeTrace, PROGRAM_LIMIT, API_KIND, openConnection } from './program/index.ts';
import { respond } from './model.ts';

/** Claim one queued turn before touching the model. */
async function claim(tx, id, now) {
  const thread = await tx.get('assistant_thread', id);
  if (!thread?.pending.length || (thread.state === 'running' && thread.until > now)) return null;
  const turn = await tx.get('assistant_turn', thread.pending[0]);
  const agent = await tx.get('assistant', thread.assistant);
  const project = await tx.get('project', thread.project);
  if (!agent || !turn || !project?.key || project.deletedAt) return null;
  return claimSnapshot(tx, thread, turn, agent, project, now);
}
/** Read shared skill instructions and claim the corresponding assistant turn together. */
async function claimSnapshot(tx, thread, turn, agent, project, now) {
  const live = await activeDevice(tx, turn);
  const skills = live && ordinary(turn) ? await claimSkills(tx, agent) : [];
  const api = await tx.get(API_KIND, agent.id);
  return { ...takeLease(tx, thread, turn, agent, project, now, live), skills, api };
}
/** Persist the claim before issuing an external call. */
function takeLease(tx, thread, turn, agent, project, now, live) {
  const token = randomUUID();
  tx.put('assistant_thread', thread.id, { ...thread, state: 'running', token, until: now + LEASE_MS });
  tx.put('assistant_turn', turn.id, { ...turn, state: 'running' });
  return { thread, turn, agent, project, token, live, interrupted: !live || thread.state === 'running' };
}
/** Only the claimant can publish. Erasure or a newer lease fences late workers. */
async function finish(tx, job, reply: string | null) {
  const thread = await tx.get('assistant_thread', job.thread.id);
  if (thread?.token !== job.token || !(await tx.get('assistant_turn', job.turn.id))) return;
  if (!(await activeDevice(tx, job.turn)) || (job.fence && !(await mayRead(tx, job.fence)))) reply = null;
  const text = unpack('turn', job.turn).text;

  prepareTrace(job, reply);
  advance(tx, thread, text, job.private ? null : reply);
  const turn = { ...job.turn, ...(job.fence && { calendarFence: job.fence }) };
  return saveResult(tx, turn, { text, reply, reaction: reply && !job.private ? job.reaction : undefined }, job.private);
}
/** The test client can keep polling a committed reply while its terminal observer finishes. */
function prepareTrace(job, reply) {
  if (job.turn.channel !== 'test' || !job.trace) return;
  const name = reply ? 'turn.completed' : 'turn.failed';
  const pending = !!snapshot(job.agent).program.events[name];
  job.turn.trace = [...job.trace, { name, status: pending ? 'handler pending' : 'observed' }];
  if (pending) job.turn.traceUntil = Date.now() + PROGRAM_LIMIT.wall;
}
/** Publish the saved reply and delivery atomically. */
async function saveResult(tx, turn, { text, reply, reaction }, privateCalendar) {
  const state = reply ? 'completed' : 'failed';
  const payload = resultPayload(turn, text, reply, privateCalendar, reaction);
  tx.put('assistant_turn', turn.id, { ...turn, state, ...payload, expiresAt: Date.now() + RECEIPT_TTL_MS });
  const queued = await outbox(tx, turn, reply, !privateCalendar, reaction);
  notify(tx, turn, state);
  return { state, queued, value: payload.value };
}
/** Deliver only opaque references in project events. */
function notify(tx, turn, state) {
  if (turn.channel === 'test') return;
  const event = state === 'completed' ? 'assistant.reply.ready' : 'assistant.reply.failed';
  tx.emit(turn.project, event, null, { assistantId: turn.assistant, messageId: turn.id });
}
/** Retain bounded conversation context when a reply is successfully persisted. */
function advance(tx, thread, text, reply) {
  const pending = thread.pending.slice(1);
  const history = withExchange(thread, text, reply);
  const value = reply ? pack('memory', thread, history) : thread.value;
  const state = pending.length ? 'queued' : 'idle';
  tx.put('assistant_thread', thread.id, { ...thread, pending, state, value, token: null, until: null });
}
/** Keep complete pairs of contact and assistant turns. */
function withExchange(thread, text, reply) {
  const exchange = [
    { role: 'user', content: text },
    { role: 'assistant', content: reply },
  ];
  return [...memory(thread), ...exchange].slice(-LIMITS.history);
}
/** History for this contact only, in exchange order. */
const memory = (thread) => (thread.value ? unpack('memory', thread) : []);
/** Execute external work outside the retryable storage transaction. */
export async function processThread(id, service = control(), answer = respond) {
  const job = await service.store.transact((tx) => claim(tx, id, Date.now()));
  if (!job) return false;
  await perform(service, job, answer);
  return true;
}
/** Signal typing only around a claimed turn and publish its result atomically. */
async function perform(service, job, answer) {
  const stopTyping = job.interrupted ? undefined : typing(job.turn);
  let reply: string | null = null;
  try {
    reply = await replyOrApology(service, job, answer);
  } finally {
    stopTyping?.();
    await publish(service, job, reply);
  }
}
/** The reply, or the apology when an ordinary turn fails; a turn with no apology still fails as before. */
async function replyOrApology(service, job, answer) {
  try {
    return await claimedReply(service, job, answer);
  } catch (error) {
    const sorry = apology(job);
    if (!sorry) throw error;
    console.error('[assistants] turn failed; the contact was asked to send it again');
    return sorry;
  }
}
/**
 * What an ordinary turn that failed (a model or tool error, a timeout) sends instead of silence. The
 * exchange is then kept like any other, so the contact's message stays in the conversation and the
 * next reply can still answer it. Private commands and recovered turns keep their old outcome.
 */
function apology(job): string | null {
  return job.interrupted || job.private ? null : FAILED_TURN_REPLY;
}
/** Determine receipt privacy before any provider call or recovery can fail. */
async function claimedReply(service, job, answer) {
  job.private = !ordinary(job.turn);
  if (!job.interrupted) return replyTo(service, job, answer);
  if (job.live && !job.private) job.trace = runtimeTrace(job.turn.channel === 'test');
  return null;
}
/** A recovered ordinary turn may report failure without replaying work or running private commands. */
const ordinary = (turn) => !calendarIntent(unpack('turn', turn).text);
/** Notify the device after the reply and its outbox row have committed. */
async function publish(service, job, reply) {
  const result = await service.store.transact((tx) => finish(tx, job, reply));
  if (result && job.trace) await terminal(service, job, result);
  if (job.turn.channel === 'whatsapp') notifyDevice(job.turn.assistant);
}
/** A new model turn sees only this assistant and this contact's prior messages. */
async function replyTo(service, job, answer) {
  const text = unpack('turn', job.turn).text;
  const calendar = await calendarReply(job.turn, text);
  if (!calendar) return programmedReply(service, job, text, answer);
  job.fence = 'fence' in calendar ? calendar.fence : null;
  return calendar.reply;
}
/** Run ordinary hooks around a reply; privileged contact commands bypass builder code. */
async function programmedReply(service, job, text, answer) {
  const { program } = snapshot(job.agent);
  job.trace = runtimeTrace(job.turn.channel === 'test');
  await started(program, job);
  const input = { text, channel: job.turn.channel };
  const received = program.events['message.received'] ? await event(program, 'message.received', input, job.trace) : {};
  let reply = received.reply ?? (await modelReply(service, job, text, answer, program, received.context));
  if (program.events['reply.prepared']) reply = await prepared(program, job, { ...input, reply });
  return reply.slice(0, LIMITS.text);
}
/** The builder's hook may rewrite the reply; a reaction chosen for the model's own words does not go out with different ones. */
async function prepared(program, job, input) {
  const reply = await event(program, 'reply.prepared', input, job.trace);
  if (reply !== input.reply) job.reaction = undefined;
  return reply;
}
/** Start observing only after privileged commands have been excluded. */
async function started(program, job) {
  const info = turnInfo(job);
  if (job.turn.firstContact) await observe(program, 'contact.first_seen', info, job.trace);
  await observe(program, 'turn.started', info, job.trace);
}
/** Safe metadata for post-commit observers. */
const turnInfo = (job) => ({ channel: job.turn.channel, messageId: job.turn.id });
/** Run observers only on committed transitions and never inside a retryable transaction. */
async function terminal(service, job, result) {
  const { program } = snapshot(job.agent);
  await observe(program, 'turn.' + result.state, turnInfo(job), job.trace);
  if (result.queued) await observe(program, 'whatsapp.reply.queued', turnInfo(job), job.trace);
  if (job.turn.channel === 'test') await service.store.transact((tx) => saveTrace(tx, job, result.value));
}
/** A late observer cannot recreate a deleted test receipt. */
async function saveTrace(tx, job, committedValue) {
  const row = await tx.get('assistant_turn', job.turn.id);
  if (row?.value === committedValue) tx.put('assistant_turn', row.id, { ...row, trace: job.trace, traceUntil: null });
}
/** A normal text sees private skills but never a calendar code or event. */
async function modelReply(service, job, text, answer, program, context) {
  const key = service.projectKey(job.project);
  const definition = view(job.agent);
  const instructions = [definition.instructions, ...job.skills.map((s) => s.name + '\n' + s.instructions)].join('\n\n');
  const options = replyOptions(job, definition, program, context);
  const { text: reply, reaction } = splitReaction(await answer(key, instructions, memory(job.thread), text, options));
  if (!reply) throw Error('Empty assistant reply');
  job.reaction = reaction;
  return reply.slice(0, LIMITS.text);
}
/** Freeze the assistant settings used by the current turn. */
function replyOptions(job, definition, program, context) {
  const turn = { ...job.turn, browserProfileId: definition.browserProfileId };
  const browse = definition.plugins.includes('public-web');
  const call = callContext(job);
  return { ...job, turn, program, context, pin: definition.model, connections: definition.connections, browse, call };
}
/**
 * Channels whose sender Oya itself verified: WhatsApp's own number, or a gateway that signed the
 * message. Only there is the message id offered as a reference for a member's yes; on the sdk or test
 * channels anyone with a project key can name any contact, so a tool that needs it is refused.
 */
const VERIFIED_CHANNELS = ['whatsapp', 'webhook'];
/** The turn's API and the contact it is for, both from storage: nothing the model says chooses either. */
const callContext = (job) => ({
  channel: job.turn.channel,
  messageId: VERIFIED_CHANNELS.includes(job.turn.channel) ? job.turn.id : undefined,
  connection: openConnection(job.api),
  contact: job.turn.sender ? unpack('turn-sender', { ...job.turn, value: job.turn.sender }) : null,
});
/** Recover queued messages and expired claims without overlapping scans on one replica. */
async function scan() {
  calendarRecovery();
  void recoverLookups().catch(() => console.error('[assistants] browser cleanup delayed'));
  for (const row of await control().store.list('assistant_thread', { states: ['queued', 'running'] })) schedule(row.id);
}
/** Draining one contact at a time preserves order without blocking independent conversations. */
const pendingThreads = new Set<string>();
const activeThreads = new Map<string, Promise<void>>();
/** A notification received during an active turn survives until the current claim is released. */
function schedule(id: string) {
  if (!timer) return;
  pendingThreads.add(id);
  pump();
}
/** Apply a process-wide concurrency ceiling to scans and immediate notifications together. */
function pump() {
  for (const id of pendingThreads) {
    if (!timer || activeThreads.size >= ACTIVE_CONTACTS) break;
    if (activeThreads.has(id)) continue;
    pendingThreads.delete(id);
    const task = runScheduled(id).finally(() => released(id));
    activeThreads.set(id, task);
  }
}
/** Release local capacity after the database records the outcome. */
function released(id: string) {
  activeThreads.delete(id);
  pump();
}
/** Continue a thread that already has additional queued turns after completing its head. */
async function runScheduled(id: string) {
  const claimed = await processThread(id).catch(reportFailure);
  if (!claimed) return;
  const row = await control()
    .store.get('assistant_thread', id)
    .catch(() => null);
  if (timer && row?.state === 'queued') pendingThreads.add(id);
}
/** Resolve aliases from the committed turn, and deliver saved command replies directly. */
function onAccepted(id: string) {
  void control()
    .store.get('assistant_turn', id)
    .then((row) => {
      if (row?.state === 'queued') schedule(row.thread);
      else if (row?.state === 'completed' && row.channel === 'whatsapp') notifyDevice(row.assistant);
    })
    .catch(() => console.error('[assistants] receipt notification failed'));
}
/** Background processing starts only on opted-in deployments. */
let timer: ReturnType<typeof setInterval> | undefined;
let scanning = false;
/** Start one recovery loop per replica. */
export function startAssistants() {
  if (!enabled() || timer) return;
  startDevices();
  timer = setInterval(tick, RECOVERY_MS);
  timer.unref();
  dispatch.on('accepted', onAccepted);
  tick();
}
/** Keep a single scan in flight and consume failures on the timer boundary. */
function tick() {
  if (scanning) return;
  scanning = true;
  void scan()
    .catch(() => console.error('[assistants] inbox scan failed'))
    .finally(() => {
      scanning = false;
    });
}
/** Stop scheduling new work during shutdown; a claimed turn is durably fenced. */
export async function stopAssistants() {
  dispatch.off('accepted', onAccepted);
  pendingThreads.clear();
  clearInterval(timer);
  timer = undefined;
  if (activeThreads.size) await drainActive();
  stopDevices();
}
/** Bound the time a terminating replica holds its active claims. */
function drainActive() {
  return Promise.race([
    Promise.allSettled(activeThreads.values()),
    new Promise((r) => setTimeout(r, REPLY_DRAIN_MS).unref()),
  ]);
}

/** Fence replies and model admission against unlink and device replacement. */
async function activeDevice(tx, turn) {
  if (turn.channel !== 'whatsapp') return true;
  await tx.lock('assistant', turn.assistant);
  if ((await tx.get('assistant_device', turn.assistant))?.generation !== turn.generation) return false;
  await tx.lock('assistant_device', turn.assistant);
  const d = await tx.get('assistant_device', turn.assistant);
  return d?.generation === turn.generation && permits(await tx.get('assistant', turn.assistant), d, turn);
}

/** Recovery rechecks any unfinished database claim. */
function reportFailure() {
  console.error('[assistants] turn processing failed');
  return false;
}

/** Keep one remote revocation scan in flight on this replica. */
let calendarScan: Promise<void> | undefined;
/** Schedule cleanup independently of contact queues. */
function calendarRecovery() {
  calendarScan ??= recoverCalendars()
    .catch(() => console.error('[assistants] calendar cleanup delayed'))
    .finally(() => {
      calendarScan = undefined;
    });
}
