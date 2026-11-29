/** Store linked-device credentials and Signal key updates encrypted under their project and device generation. */
import verifyPrivateLogs from '../../../../install/private-signal-logs.mjs';
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import { control } from '../../control/service.ts';
import { digest, pack, unpack } from '../records.ts';
import { current } from './store.ts';

/** Derive opaque storage IDs without exposing phone numbers in the plaintext index. */
const keyId = (d, type, id) => digest(d.generation, type, id);
/** Restore binary fields using the protocol library's serialization. */
async function read(tx, d, type, id) {
  const row = await tx.get('assistant_device_key', keyId(d, type, id));
  if (!row) return null;
  const value = JSON.parse(unpack('wa-key', row), BufferJSON.reviver);
  return type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
}
/** Read then write so that updates participate in the store's optimistic concurrency check. */
async function write(tx, d, type, id, value) {
  const row = { id: keyId(d, type, id), assistant: d.id, project: d.project };
  await tx.get('assistant_device_key', row.id);
  if (!value) return tx.delete('assistant_device_key', row.id);
  const sealed = pack('wa-key', row, JSON.stringify(value, BufferJSON.replacer));
  tx.put('assistant_device_key', row.id, { ...row, value: sealed });
}
/** Keep protocol batches atomic and reject writes from an expired device lease. */
const transaction = (d, operation) =>
  control().store.transact(async (tx) => {
    await current(tx, d);
    return operation(tx);
  });
/** Baileys key repository for a single linked device. */
const keysFor = (d) => ({
  get: (type, ids) => getKeys(d, type, ids),
  set: (data) =>
    transaction(d, async (tx) => {
      for (const [type, values] of Object.entries(data))
        for (const [id, v] of Object.entries(values)) await write(tx, d, type, id, v);
    }),
});
/** Persist the initial device identity before offering a pairing code. */
export async function authentication(d) {
  verifyPrivateLogs();
  const creds = await credentials(d);
  const state = { creds: JSON.parse(creds, BufferJSON.reviver), keys: keysFor(d) };
  return { state, save: () => transaction(d, (tx) => write(tx, d, 'auth', 'credentials', state.creds)) };
}

/** Persist a newly generated identity before pairing. */
function credentials(d) {
  return transaction(d, async (tx) => {
    const existing = await read(tx, d, 'auth', 'credentials');
    if (existing) return JSON.stringify(existing, BufferJSON.replacer);
    const fresh = initAuthCreds();
    await write(tx, d, 'auth', 'credentials', fresh);
    return JSON.stringify(fresh, BufferJSON.replacer);
  });
}

/** Rehydrate binary and protocol fields after the database clones its transaction result. */
async function getKeys(d, type, ids) {
  const rows = await transaction(d, async (tx) =>
    JSON.stringify(await Promise.all(ids.map(async (id) => [id, await read(tx, d, type, id)])), BufferJSON.replacer),
  );
  const entries = JSON.parse(rows, BufferJSON.reviver);
  return Object.fromEntries(entries.map(([id, v]) => [id, decodeKey(type, v)]));
}
/** App state keys need protobuf methods after deserialization. */
const decodeKey = (type, value) =>
  type === 'app-state-sync-key' && value ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
