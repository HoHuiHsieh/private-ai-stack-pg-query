import { targetPool } from "./target";

/**
 * Reads the target database's structure from INFORMATION_SCHEMA. This is the context the
 * LLM uses to write a correct SELECT: it sees the real table and column names, types, and
 * which columns are part of primary keys.
 *
 * Only the user's own schema is listed (the `public` schema by default, or a specific one
 * passed in). System schemas are excluded.
 */

export type ColumnInfo = {
  table: string;
  column: string;
  data_type: string;
  is_nullable: boolean;
  is_primary_key: boolean;
};

export type TableInfo = {
  table: string;
  columns: ColumnInfo[];
};

function poolFor(connectionString: string) {
  return targetPool(connectionString);
}

/** Lists the user's tables (base tables only, no views/system) with their columns. */
export async function listTables(connectionString: string, schema = "public"): Promise<TableInfo[]> {
  const pool = poolFor(connectionString);
  const client = await pool.connect();
  try {
    const tables = await client.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
      [schema],
    );
    if (tables.rows.length === 0) return [];

    const cols = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string; is_pk: boolean }>(
      `SELECT t.table_name,
              c.column_name,
              c.data_type,
              c.is_nullable,
              COALESCE(pk.column_name IS NOT NULL, false) AS is_pk
         FROM information_schema.tables t
         JOIN information_schema.columns c
           ON c.table_schema = t.table_schema AND c.table_name = t.table_name
         LEFT JOIN (
              SELECT kcu.table_schema, kcu.table_name, kcu.column_name
                FROM information_schema.table_constraints tc
                JOIN information_schema.key_column_usage kcu
                  ON kcu.constraint_name = tc.constraint_name
                 AND kcu.table_schema = tc.table_schema
               WHERE tc.constraint_type = 'PRIMARY KEY'
         ) pk
           ON pk.table_schema = c.table_schema AND pk.table_name = c.table_name AND pk.column_name = c.column_name
        WHERE t.table_schema = $1 AND t.table_type = 'BASE TABLE'
        ORDER BY t.table_name, c.ordinal_position`,
      [schema],
    );

    const byTable = new Map<string, ColumnInfo[]>();
    for (const row of cols.rows) {
      const list = byTable.get(row.table_name) ?? [];
      list.push({
        table: row.table_name,
        column: row.column_name,
        data_type: row.data_type,
        is_nullable: row.is_nullable === "YES",
        is_primary_key: row.is_pk,
      });
      byTable.set(row.table_name, list);
    }
    return tables.rows.map((t) => ({ table: t.table_name, columns: byTable.get(t.table_name) ?? [] }));
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Renders the table/column list as a compact text block for the LLM prompt.
 * Example:
 *   employees (id integer PK, name text, salary numeric)
 *   departments (id integer PK, title text)
 */
export function renderSchema(tables: TableInfo[]): string {
  if (tables.length === 0) return "(no tables found in the requested schema)";
  return tables
    .map((t) => {
      const cols = t.columns
        .map((c) => `${c.column} ${c.data_type}${c.is_primary_key ? " PK" : ""}`)
        .join(", ");
      return `${t.table} (${cols})`;
    })
    .join("\n");
}
