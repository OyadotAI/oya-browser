/** Exercise durable conversation ordering, scope, replay and erasure against the transactional store. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ownDataDir } from '../../support/data-dir.ts';
ownDataDir();
const { control } = await import('../../../../src/modules/control/service.ts');
const { create } = await import('../../../../src/modules/assistants/records.ts');
const { submit, message, threadKey, forgetContact } = await import('../../../../src/modules/assistants/inbox.ts');
const { processThread } = await import('../../../../src/modules/assistants/worker.ts');
const project = (await control().project('owner')).id;
const assistant = (await create(project, { name: 'Muse', instructions: 'Be brief' })).id;
const body = { contact: 'one', messageId: 'm1', text: 'My color is blue' };
it('deduplicates concurrent retries and refuses a changed payload', async () => {
  const send = () => submit(project, assistant, 'sdk', body);
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.id, b.id);
  await assert.rejects(submit(project, assistant, 'sdk', { ...body, text: 'different' }), /already used/);
});
it('remembers completed turns and isolates test traffic from SDK traffic', async () => {
  const contact = 'memory';
  const payload = { ...body, contact };
  const id = threadKey(project, assistant, 'sdk', contact);
  const sent = await submit(project, assistant, 'sdk', payload);
  await processThread(id, control(), async () => 'Blue.');
  assert.equal((await message(project, assistant, sent.id)).reply, 'Blue.');
  await submit(project, assistant, 'sdk', { ...payload, messageId: 'm2', text: 'Which color?' });
  await processThread(id, control(), async (_key, _instructions, history) => {
    assert.equal(history[1].content, 'Blue.');
    return 'Blue.';
  });
  const test = await submit(project, assistant, 'test', payload);
  assert.notEqual(test.id, sent.id);
  await forgetContact(project, assistant, 'sdk', contact);
  await assert.rejects(message(project, assistant, sent.id), /not found/);
  assert.equal((await message(project, assistant, test.id)).state, 'queued');
});

it('links two authenticated channels once and erases both histories together', async () => {
  const sdk = { ...body, contact: 'app-member-8' };
  const id = threadKey(project, assistant, 'sdk', sdk.contact);
  await submit(project, assistant, 'sdk', sdk);
  await processThread(id, control(), async () => 'Remembered blue.');
  const invite = await submit(project, assistant, 'sdk', { ...sdk, messageId: 'proof', text: '/link' });
  const code = invite.reply.match(/\/link ([\w-]+)/)[1];
  const link = { contact: 'external-eight', messageId: 'join', text: '/link ' + code };
  await submit(project, assistant, 'webhook', link);
  await assert.rejects(submit(project, assistant, 'webhook', { ...link, contact: 'another' }), /Invalid or expired/);
  await submit(project, assistant, 'webhook', { ...link, messageId: 'question', text: 'My color?' });
  await processThread(id, control(), async (_key, _instr, history) => {
    assert.equal(history[1].content, 'Remembered blue.');
    return 'Blue.';
  });
  await forgetContact(project, assistant, 'webhook', link.contact);
  await assert.rejects(message(project, assistant, invite.id), /not found/);
});

it('verifies a signed inbound message and refuses the previous signing key after rotation', async () => {
  const { createHmac } = await import('node:crypto');
  const { rotate, receive } = await import('../../../../src/modules/assistants/webhook.ts');
  const { secret } = await rotate(project, assistant);
  const timestamp = String(Date.now());
  const payload = JSON.stringify([timestamp, assistant, body.contact, body.messageId, body.text]);
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  const accepted = await receive(assistant, body, timestamp, signature);
  assert.equal(accepted.state, 'queued');
  await rotate(project, assistant);
  await assert.rejects(receive(assistant, body, timestamp, signature), /Invalid assistant signature/);
});

it('shows the reaction on the test receipt, keeps the marker out of the reply and memory, and fails a reply with no words', async () => {
  const contact = 'reacts';
  const payload = { contact, messageId: 'r1', text: 'Thanks, booked!' };
  const id = threadKey(project, assistant, 'test', contact);
  const sent = await submit(project, assistant, 'test', payload);
  await processThread(id, control(), async () => '[react:🙏] You are welcome.');
  const receipt = await message(project, assistant, sent.id);
  assert.deepEqual([receipt.reply, receipt.reaction], ['You are welcome.', '🙏']);
  const next = await submit(project, assistant, 'test', { ...payload, messageId: 'r2', text: 'Bye' });
  const wordless = processThread(id, control(), async (_key, _instructions, history) => {
    assert.doesNotMatch(JSON.stringify(history), /react:/);
    return '[react:👍]';
  });
  await wordless;
  const failed = await message(project, assistant, next.id);
  assert.equal(failed.reply, 'Sorry, something went wrong on my side. Could you send that again?');
});

it('sends no reaction when the builder hook rewrites the reply the reaction was chosen for', async () => {
  const { saveProgram } = await import('../../../../src/modules/assistants/program/index.ts');
  const hooked = (await create(project, { name: 'Hooked', instructions: 'Be brief' })).id;
  const program = { events: { 'reply.prepared': 'return "We cannot help with that.";' }, tools: [] };
  await saveProgram(project, hooked, { revision: 0, program });
  const sent = await submit(project, hooked, 'test', { contact: 'h', messageId: 'h1', text: 'Booked!' });
  await processThread(threadKey(project, hooked, 'test', 'h'), control(), async () => '[react:🎉] Great.');
  const receipt = await message(project, hooked, sent.id);
  assert.deepEqual([receipt.reply, receipt.reaction], ['We cannot help with that.', undefined]);
});
