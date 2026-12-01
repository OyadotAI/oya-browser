/** Public event contracts used by validation, sample execution and the dashboard picker. */
const conversation = 'Conversation and turns';
const execution = 'Execution';
const whatsapp = 'WhatsApp';
const turn = { channel: 'test', messageId: 'example-message' };
const observer = 'Observe only. Return values are ignored.';
/** Describe an observation point using only the metadata passed at runtime. */
function observe(name, label, group, when, sample) {
  return { name, label, group, when, sample, help: observer, code: 'console.log(input);' };
}
/** Give each actual operation the same three outcome contracts. */
function operation(name, label, description, sample) {
  return [
    observe(name + '.started', label + ' started', execution, 'Before ' + description + '.', sample),
    observe(name + '.succeeded', label + ' succeeded', execution, 'After ' + description + ' succeeds.', sample),
    observe(name + '.failed', label + ' failed', execution, 'After ' + description + ' fails.', {
      ...sample,
      reason: 'Operation failed',
    }),
  ];
}
/** Only the original two hooks may alter an ordinary conversation. */
const transforms = [
  {
    name: 'message.received',
    label: 'Message received',
    group: conversation,
    when: 'Before an ordinary contact message is answered.',
    sample: { text: 'Hello', channel: 'test' },
    code: 'return { context: input.text };',
    help: 'Return { context: "…" } for the model, or { reply: "…" } to answer directly.',
  },
  {
    name: 'reply.prepared',
    label: 'Reply prepared',
    group: conversation,
    when: 'Once the reply is ready for its final edit.',
    sample: { text: 'Hello', channel: 'test', reply: 'Hi there!' },
    code: 'return input.reply;',
    help: 'Return the final reply text.',
  },
];
/** Ordered groups are sent with the program so clients discover exactly what this server can execute. */
export const eventCatalog = [
  observe(
    'contact.first_seen',
    'First contact',
    conversation,
    'On the first ordinary turn in a new conversation.',
    turn,
  ),
  observe('turn.started', 'Turn started', conversation, 'When the worker begins answering an ordinary message.', turn),
  ...transforms,
  observe('turn.completed', 'Turn completed', conversation, 'After the reply is committed.', turn),
  observe('turn.failed', 'Turn failed', conversation, 'After the turn is recorded as failed.', turn),
  ...operation('model', 'Model call', 'a request to the model provider', { model: 'example-model' }),
  ...operation('browser', 'Browser lookup', 'a public page lookup', { mode: 'url' }),
  ...operation('tool', 'Tool', 'a standalone JavaScript tool call', { tool: 'greet_contact' }),
  ...operation('workflow', 'Workflow', 'workflow execution', { workflow: 'welcome' }),
  ...operation('workflow.step', 'Workflow step', 'execution of a workflow step', {
    workflow: 'welcome',
    step: 1,
    tool: 'greet_contact',
  }),
  observe('whatsapp.connected', 'Device connected', whatsapp, 'When a linked device becomes ready.', {
    channel: 'whatsapp',
  }),
  observe(
    'whatsapp.disconnected',
    'Device disconnected',
    whatsapp,
    'When a ready device loses its connection or is unlinked.',
    { channel: 'whatsapp' },
  ),
  observe('whatsapp.reply.queued', 'Reply queued', whatsapp, 'When an ordinary reply enters the WhatsApp outbox.', {
    ...turn,
    channel: 'whatsapp',
  }),
  observe('whatsapp.reply.submitted', 'Reply submitted', whatsapp, 'When WhatsApp accepts the outgoing submission.', {
    ...turn,
    channel: 'whatsapp',
  }),
  observe(
    'whatsapp.delivery.uncertain',
    'Delivery uncertain',
    whatsapp,
    'When a send ends without confirmation or a worker recovers an interrupted send.',
    { ...turn, channel: 'whatsapp' },
  ),
];
