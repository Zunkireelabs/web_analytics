// A database connection that lands on a read-only backend (a provider failover or maintenance: SQLSTATE 25006) rejects every write and, left in the pool, keeps doing so
// until it idles out. Seen 2026-12-18: 152 rejected writes in an hour (worker claims, lease renewals, error records).
// The server refuses such a write BEFORE running it, so repeating the same statement on a fresh connection cannot do it twice. The bad connection is destroyed (a client
// released with an error is dropped by pg-pool, exactly as pg-pool's own query() does) instead of going back into the pool.
// pool.query retries up to `retries` times. Statements run through pool.connect() (transactions) are not repeated, but the connection that refused one is dropped.
// shortcut: BEGIN READ WRITE only overrides the session default; if the server itself refuses writes (a real read-only replica, a disk-full lock) the error still reaches the caller after the retries.
export const READ_ONLY_SQLSTATE = '25006';
const isReadOnly = (err) => err?.code === READ_ONLY_SQLSTATE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function recoverFromReadOnly(pool, { retries = 2, backoffMs = 250, log = (m) => console.error(m) } = {}) {
  // A stand-in pool (tests that fake `pg`) may have no connect(): nothing to recover there, and importing db.js must not crash.
  if (typeof pool?.connect !== 'function' || typeof pool?.query !== 'function') return pool;
  const connect = pool.connect.bind(pool);
  const query = pool.query.bind(pool);

  pool.query = async (...args) => {
    if (typeof args[args.length - 1] === 'function') return query(...args); // callback style: left to pg
    for (let n = 0; ; n++) {
      const client = await connect();
      try {
        const result = await client.query(...args);
        client.release();
        return result;
      } catch (err) {
        client.release(err);
        if (!isReadOnly(err)) throw err;
        // The session default was read-only (seen behind the Supabase pooler: default_transaction_read_only=on, source "session", on most fresh connections). A transaction that says
        // READ WRITE overrides that default, so the statement is repeated that way on a fresh connection before giving up: it succeeds even when every backend carries the flag.
        log(`[db] a connection was read-only (25006); dropped it and repeating the statement in an explicit READ WRITE transaction (${n + 1}/${retries})`);
        if (n >= retries) throw err;
        const rw = await connect();
        try {
          await rw.query('BEGIN READ WRITE');
          const result = await rw.query(...args);
          await rw.query('COMMIT');
          rw.release();
          return result;
        } catch (e2) {
          await rw.query('ROLLBACK').catch(() => {});
          rw.release(e2);
          if (!isReadOnly(e2) || n + 1 >= retries) throw e2;
        }
        await sleep(backoffMs * (n + 1));
      }
    }
  };

  pool.connect = async (...args) => {
    if (typeof args[args.length - 1] === 'function') return connect(...args);
    const client = await connect();
    let readOnly = false;
    const clientQuery = client.query;
    client.query = (...a) => {
      const out = clientQuery.apply(client, a);
      return out && typeof out.catch === 'function' ? out.catch((err) => { if (isReadOnly(err)) readOnly = true; throw err; }) : out;
    };
    const release = client.release;
    client.release = (err) => {
      client.query = clientQuery;
      return release.call(client, err || (readOnly ? new Error('read-only database connection') : undefined));
    };
    return client;
  };
  return pool;
}
