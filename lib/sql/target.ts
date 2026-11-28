import { Pool, type PoolClient, type QueryResultRow } from "pg";

/**
 * Runs generated queries against the user's target database.
 *
 * The connection string is stored per user in the shared secrets table (set via the
 * pg-query_set_database secure form) and decrypted on demand. A fresh Pool is created per
 * call and closed afterwards, so a bad or unreachable target never leaks a connection
 * into the service's own pool.
 *
 * Every query runs inside `BEGIN READ ONLY` with a statement_timeout, so Postgres itself
 * refuses any write even if the SQL guard were bypassed.
 */

export type TargetResult = {
  columns: string[];
  rows: QueryResultRow[];
  rowCount: number;
  truncated: boolean;
};

function maxRows(): number {
  const n = Number(process.env.PG_QUERY_MAX_ROWS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200;
}

function timeoutMs(): number {
  const n = Number(process.env.PG_QUERY_QUERY_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 15000;
}

/** Opens a short-lived pool for the target database. The caller must close it. */
export function targetPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
}

/**
 * Runs one read-only SELECT against the target database. The query is executed inside a
 * read-only transaction; any write raises an error from Postgres. Rows are capped at
 * PG_QUERY_MAX_ROWS (default 200); `truncated` reports whether more rows existed.
 */
export async function runSelect(connectionString: string, sql: string): Promise<TargetResult> {
  const pool = targetPool(connectionString);
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs()}`);
    const res = await client.query(sql);
    await client.query("COMMIT");
    const limit = maxRows();
    const rows = res.rows.slice(0, limit);
    return {
      columns: res.fields.map((f) => f.name),
      rows,
      rowCount: res.rowCount ?? rows.length,
      truncated: (res.rowCount ?? 0) > limit,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // connection may already be gone
    }
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Returns the target database's name and version, used to confirm a stored connection
 * string works. Runs a trivial read-only query.
 */
export async function probeTarget(connectionString: string): Promise<{ database: string; version: string }> {
  const pool = targetPool(connectionString);
  const client: PoolClient = await pool.connect();
  try {
    const db = await client.query<{ current_database: string }>("SELECT current_database() AS current_database");
    const ver = await client.query<{ version: string }>("SELECT version() AS version");
    return {
      database: db.rows[0]?.current_database ?? "",
      version: ver.rows[0]?.version ?? "",
    };
  } finally {
    client.release();
    await pool.end();
  }
}
