/**
 * The Postgres driver: every table in the oya_browser schema, through one pg
 * pool per database URL (DATABASE_URL, and KEEL_DATABASE_URL for Keel's own
 * database). The schema comes from server/migrations.
 */
import { HttpError } from '../errors.ts';
import { Status } from '../http-status.ts';
import {
  DB_BATCH_ROWS,
  DEFAULT_DB_TLS,
  DEFAULT_POOL_MAX,
  PG_CONNECT_TIMEOUT_MS,
  PG_IDLE_TIMEOUT_MS,
  PG_KEEPALIVE_DELAY_MS,
  pgQueryTimeoutMs,
} from '../constants.ts';
import { rowFromStored, TABLES } from './schema.ts';
import { whereSql, tailSql, conflictSql, setSql, type Bind } from './sql.ts';
import type { Connection, ControlRemote, Row, SelectOptions, Where } from './connection.ts';

/**
 * The pg pools, one per database URL, each opened on first use and shared by every table on it. One per URL,
 * not one per process: a second database (Keel's) handed the first pool would write its rows there, silently.
 */
const pools = new Map<string, any>();

/** The pg module, which only this driver needs, loaded on demand. */
async function loadPg() {
  try {
    return (await import('pg')).default;
  } catch {
    throw new HttpError(Status.UNAVAILABLE, 'Postgres storage is configured but the "pg" package is not installed', {
      code: 'storage_unavailable',
    });
  }
}

/** The pool for this database, opened on first use. */
async function getPool(connectionString: string) {
  if (pools.has(connectionString)) return pools.get(connectionString);
  const pool = new (await loadPg()).Pool(poolOptions(connectionString));
  // A pool that emits an unhandled 'error' takes the process down with it.
  pool.on('error', (err) => console.error('[pg] idle client error:', err.message));
  pools.set(connectionString, pool);
  return pool;
}

/** Close one database's pool, if it was opened. */
async function closePool(connectionString: string) {
  const pool = pools.get(connectionString);
  pools.delete(connectionString);
  await pool?.end();
}

/** Pool settings: size from DATABASE_POOL_MAX, and bounded connect, idle and query times. */
function poolOptions(connectionString: string) {
  return {
    connectionString: pgConnectionString(connectionString),
    max: Number(process.env.DATABASE_POOL_MAX || DEFAULT_POOL_MAX),
    // Storage is on the request path; a hung connect must not hang a request.
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: PG_IDLE_TIMEOUT_MS,
    ...liveness(),
  };
}

/**
 * How a connection that stopped answering is let go. A statement whose answer
 * never comes fails and the pool drops that connection; keepalive probes idle
 * sockets as a backstop for a peer that vanished outright. Without these, lost answers (a
 * database restart behind Supabase's proxy) held every slot and storage stayed
 * down until the server was restarted.
 */
const liveness = () => ({
  query_timeout: pgQueryTimeoutMs(),
  keepAlive: true,
  keepAliveInitialDelayMillis: PG_KEEPALIVE_DELAY_MS,
});

/**
 * The connection string with sslmode read as libpq reads it, the way psql and
 * migrations/run.mjs already do: `require` encrypts without verifying the
 * certificate, `verify-full` verifies it. node-postgres otherwise treats
 * `require` as `verify-full`, which refuses a provider signing with its own CA
 * (Supabase does) under the URL its dashboard hands out. A string that already
 * says uselibpqcompat is left as it is.
 */
export function libpqSslModes(connectionString: string) {
  if (/[?&]uselibpqcompat=/.test(connectionString)) return connectionString;
  return `${connectionString}${connectionString.includes('?') ? '&' : '?'}uselibpqcompat=true`;
}

/**
 * The connection string as node-postgres should read it under OYA_DB_TLS:
 * `libpq` (the default) keeps the URL's own sslmode as psql reads it;
 * `verify-full` requires TLS and checks the certificate and host name. Any
 * other value is refused, so a typo never falls back to plaintext.
 */
export function pgConnectionString(connectionString: string, tls = process.env.OYA_DB_TLS || DEFAULT_DB_TLS) {
  if (!Object.hasOwn(TLS_MODES, tls))
    throw new Error(`OYA_DB_TLS must be ${Object.keys(TLS_MODES).join(' or ')}, not "${tls}"`);
  return TLS_MODES[tls](connectionString);
}

/** Each OYA_DB_TLS value's rewrite of the connection string. */
const TLS_MODES: Record<string, (url: string) => string> = {
  libpq: libpqSslModes,
  'verify-full': verifyFull,
};

/**
 * The connection string forced to sslmode=verify-full: TLS is required and the
 * server's certificate must chain to a trusted CA and name the host. The CA is
 * the URL's sslrootcert, else PGSSLROOTCERT, else the system store. Libpq
 * compatibility is dropped, since it would read verify-full the same anyway
 * and its `require` is what this replaces.
 */
export function verifyFull(connectionString: string, ca = process.env.PGSSLROOTCERT) {
  const [, base, query] = connectionString.match(/^([^?]*)\??(.*)$/s);
  const params = new URLSearchParams(query);
  params.delete('uselibpqcompat');
  params.set('sslmode', 'verify-full');
  if (ca && !params.has('sslrootcert')) params.set('sslrootcert', ca);
  return `${base}?${params}`;
}

/** Close every pool that was opened. */
export async function closePgPool() {
  await Promise.all([...pools.keys()].map(closePool));
}

/** Rows of a parameterized statement. */
const run = async (connectionString: string, sql: string, params: unknown[]) =>
  (await (await getPool(connectionString)).query(sql, params)).rows;

/**
 * A statement builder's `bind`: $1, $2, … with the values collected. Objects go
 * as JSON text, because node-postgres renders a JS array as a Postgres array
 * literal ({a,b}), not as JSON, and a jsonb column or argument would arrive malformed.
 */
function binder() {
  const params: unknown[] = [];
  const bind: Bind = (value) =>
    `$${params.push(value !== null && typeof value === 'object' ? JSON.stringify(value) : value)}`;
  return { params, bind };
}

/** Where a table lives. */
const qualified = (table: string) => `oya_browser.${table}`;

/** One control function call: named notation, so argument order never has to track the SQL. */
async function callControl(connectionString: string, name: string, args: Record<string, unknown>) {
  const { params, bind } = binder();
  const named = Object.entries(args).map(([k, v]) => `${k} => ${bind(v)}`);
  const [row] = await run(connectionString, `select oya_browser.${name}(${named.join(', ')})`, params);
  // One function, one column, named after the function.
  return row ? (row[name] ?? null) : null;
}

/**
 * The control plane's `{ rpc }` client over Postgres, answering `{ data }` or
 * `{ error }`. RemoteBackend reads the error text to tell a conflict from an
 * outage, so it passes through unwrapped. Null without a connection string.
 */
export function pgRemote(connectionString = process.env.DATABASE_URL): ControlRemote | null {
  if (!connectionString) return null;
  return {
    /** Call oya_browser.<name> with named arguments. */
    rpc: (name, args = {}) => rpcResult(() => callControl(connectionString, name, args)),
  };
}

/** A call's value as `{ data }`, or its failure's text as `{ error }`. */
async function rpcResult(call: () => Promise<unknown>) {
  try {
    return { data: await call() };
  } catch (error) {
    return { error: { message: String(error.message || error) } };
  }
}

/** Postgres behind the storage contract. */
export class PostgresConnection implements Connection {
  /** Which driver this is. */
  readonly kind = 'postgres' as const;
  /** Where the database is. */
  declare readonly url: string;
  /** A driver on the database at `url`. */
  constructor(url: string) {
    this.url = url;
  }

  /** Rows of `table` matching `where`, sorted and cut as asked. */
  async select(table: string, where: Where = {}, options: SelectOptions = {}) {
    const { params, bind } = binder();
    const sql = `select * from ${qualified(table)}${whereSql(where, bind)}${tailSql(options, bind)}`;
    return (await run(this.url, sql, params)).map((row) => rowFromStored(table, row));
  }

  /** Inserts rows; with `update`, replaces a row whose key is already stored. */
  async upsert(table: string, rows: Row[], { update = false } = {}) {
    for (let i = 0; i < rows.length; i += DB_BATCH_ROWS)
      await this.insertChunk(table, rows.slice(i, i + DB_BATCH_ROWS), update);
  }

  /** One multi-row insert; the columns are those the first row names, and the rest keep their defaults. */
  private async insertChunk(table: string, rows: Row[], update: boolean) {
    const columns = Object.keys(rows[0]);
    const { params, bind } = binder();
    const values = rows.map((row) => `(${columns.map((c) => bind(row[c] ?? null)).join(', ')})`);
    const into = `insert into ${qualified(table)} (${columns.join(', ')}) values ${values.join(', ')}`;
    await run(this.url, into + conflictSql(TABLES[table]?.key ?? [], columns, update), params);
  }

  /** Sets `set` on the matching rows; answers how many changed. */
  async update(table: string, where: Where, set: Row) {
    const { params, bind } = binder();
    const sql = `update ${qualified(table)} set ${setSql(set, bind)}${whereSql(where, bind)} returning 1`;
    return (await run(this.url, sql, params)).length;
  }

  /** Deletes the matching rows; answers how many went. */
  async delete(table: string, where: Where) {
    const { params, bind } = binder();
    return (await run(this.url, `delete from ${qualified(table)}${whereSql(where, bind)} returning 1`, params)).length;
  }

  /** Whether the table exists in this storage. */
  async exists(table: string) {
    const [row] = await run(this.url, 'select to_regclass($1) is not null as found', [qualified(table)]);
    return Boolean(row?.found);
  }

  /** The control plane's remote client, or null to keep it in its own SQLite file. */
  controlRemote() {
    return pgRemote(this.url);
  }

  /** Releases this database's pool; another database's stays open. */
  async close() {
    await closePool(this.url);
  }
}

/** A NOTIFY channel this server listens on, and the only payloads it accepts on it. */
interface Channel {
  /** The channel's name, a fixed identifier (never caller input: LISTEN cannot take a parameter). */
  name: string;
  /** The payload shape accepted; anything else on the channel is ignored. */
  payload: RegExp;
}
/** WhatsApp delivery wakes: an assistant id, or a typing state with its digest. */
const ASSISTANT_CHANNEL: Channel = {
  name: 'oya_assistant_delivery',
  payload: /^(?:[\da-f-]{36}|(?:composing|paused):[\da-f]{64})$/,
};
/** A project whose owner changed, so every replica drops what it cached about the old owner. */
export const OWNER_CHANNEL: Channel = { name: 'oya_owner_changed', payload: /^prj_[\da-f]{24}$/ };

/** A dedicated session receives transient WhatsApp delivery wakes without occupying a shared query-pool slot. */
export async function assistantListener(url: string, onDevice: (id: string) => void, lost: () => void) {
  return listen(url, ASSISTANT_CHANNEL, onDevice, lost);
}
/** A dedicated session on one channel; `lost` is called when it ends, so the caller can listen again. */
export async function listen(url: string, channel: Channel, onSignal: (payload: string) => void, lost: () => void) {
  const client = new (await loadPg()).Client(poolOptions(url));
  wireNotifications(client, channel, onSignal, lost);
  return subscribe(client, channel);
}
/** Connect before handing the caller an active listener. */
async function subscribe(client, channel: Channel) {
  try {
    await client.connect();
    await client.query(`LISTEN ${channel.name}`);
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
  return () => client.end().catch(() => {});
}
/** Ignore unrelated messages and let recovery replace a broken listener. */
function wireNotifications(client, channel: Channel, onSignal, lost) {
  client.on('error', () => {
    void client.end().catch(() => {});
  });
  client.once('end', lost);
  client.on('notification', (msg) => {
    if (msg.channel === channel.name && channel.payload.test(msg.payload)) onSignal(msg.payload);
  });
}
/** Fan out only an opaque assistant ID. The owner rechecks its leases before sending. */
export async function signalAssistantDevice(url: string, id: string) {
  await signal(url, ASSISTANT_CHANNEL, id);
}
/** Sends `payload` to every replica listening on `channel`. Lossy: a replica not listening right now misses it. */
export async function signal(url: string, channel: Channel, payload: string) {
  const pool = await getPool(url);
  await pool.query('SELECT pg_notify($1, $2)', [channel.name, payload]);
}
