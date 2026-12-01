/** Run a device observer after the owning transaction commits, without exposing protocol data. */
import { readProgram, observe, runtimeTrace } from '../program/index.ts';
/** Deleting an assistant or a failed observer must not interrupt device operation. */
export async function deviceEvent(project, assistant, name, messageId?: string) {
  try {
    const { program } = await readProgram(project, assistant);
    const input = { channel: 'whatsapp', ...(messageId && { messageId }) };
    await observe(program, 'whatsapp.' + name, input, runtimeTrace());
  } catch {
    // A removed assistant has no further device events.
  }
}
/** Emit a readiness change once, after the durable device state changes. */
export async function readiness(project, assistant, before, after) {
  if ((before === 'ready') === (after === 'ready')) return;
  await deviceEvent(project, assistant, after === 'ready' ? 'connected' : 'disconnected');
}
