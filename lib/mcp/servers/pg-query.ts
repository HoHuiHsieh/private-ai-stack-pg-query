import type { McpContext, McpServerDef, McpTool } from "../server";
import { ownerOf } from "../owner";
import { elicitForm } from "../ui";
import { getSecret, getSecretMeta, setSecret, deleteSecret } from "../../secrets/store";
import { guardRequest, validateSelect } from "../../sql/guard";
import { listTables, renderSchema } from "../../sql/introspect";
import { runSelect, probeTarget } from "../../sql/target";
import { generateQuery } from "../../agent/query";

/**
 * Natural-language Postgres SELECT queries, served at /api/mcp/pg-query.
 *
 *   - pg-query_set_database: a secure form where the user enters a database name and a
 *     connection URL (postgresql://user:pass@host:port/db). Stored encrypted; the URL is
 *     never shown back to the model.
 *   - pg-query_check_database / pg-query_delete_database: report or remove the stored database
 *     (name only, never the URL).
 *   - pg-query_list_tables: read the target database's tables and columns from
 *     INFORMATION_SCHEMA.
 *   - pg-query_query: turn a natural-language request into a read-only SELECT. The request is
 *     screened (guardRequest), the schema is fetched from INFORMATION_SCHEMA, the LLM writes
 *     the SQL, the SQL is validated (validateSelect), and it runs in a read-only transaction.
 */

const SERVICE = "pg-query";
const DB_URL_SECRET = "db_url";
const DB_NAME_SECRET = "db_name";
const MAX_REQUEST_CHARS = 20000;

function parseTier(args: Record<string, unknown>): string | undefined {
  const tier = args.llm_tier;
  if (tier === undefined) return undefined;
  if (typeof tier !== "string" || !/^[a-z0-9-]{1,40}$/.test(tier)) {
    throw new Error('"llm_tier" must be a models.json tier name, e.g. "fast"');
  }
  return tier;
}

function parseRequest(args: Record<string, unknown>): string {
  const request = args.request;
  if (typeof request !== "string" || request.trim() === "") throw new Error('"request" is required');
  if (request.length > MAX_REQUEST_CHARS) {
    throw new Error(`"request" must be at most ${MAX_REQUEST_CHARS} characters`);
  }
  return request;
}

/** The user's stored connection string, or a helpful error if none is set. */
async function requireDbUrl(sub: string): Promise<string> {
  const url = await getSecret(sub, SERVICE, DB_URL_SECRET);
  if (!url) {
    throw new Error("No database is configured. Use pg-query_set_database to store a connection URL first.");
  }
  return url;
}

// ---- database secret management -------------------------------------------------------------------

const setDatabaseTool: McpTool = {
  name: "pg-query_set_database",
  description:
    "Open a secure form for the user to enter a database name and a connection URL " +
    "(e.g. postgresql://user:password@host:5432/db). The URL is encrypted and stored; it is " +
    "never shown back to the model. Required before pg-query_list_tables or pg-query_query can run.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const outcome = await elicitForm(
      ctx,
      "Enter the database name (a label) and its connection URL. The URL is encrypted and stored; it is not shown back.",
      {
        type: "object",
        properties: {
          name: { type: "string", title: "Database name (label)" },
          url: { type: "string", title: "Connection URL", format: "password" },
        },
        required: ["name", "url"],
      },
    );
    if (outcome.action === "unsupported") {
      return "This client cannot show the secure form. Use a client that supports elicitation (Open WebUI) to set the database.";
    }
    if (outcome.action !== "accept") return "Database update cancelled. Nothing was stored.";

    const name = outcome.content.name;
    const url = outcome.content.url;
    if (typeof name !== "string" || name.trim() === "" || name.length > 200) {
      throw new Error('"name" is required and must be at most 200 characters');
    }
    if (typeof url !== "string" || url.trim() === "" || url.length > 2048) {
      throw new Error('"url" is required and must be at most 2048 characters');
    }
    const trimmedUrl = url.trim();
    if (!/^postgres(ql)?:\/\//i.test(trimmedUrl)) {
      throw new Error('"url" must be a Postgres connection string, e.g. postgresql://user:pass@host:5432/db');
    }

    // Verify the connection works before storing it, so a bad URL is caught now.
    try {
      const probe = await probeTarget(trimmedUrl);
      await setSecret(sub, SERVICE, DB_URL_SECRET, trimmedUrl);
      await setSecret(sub, SERVICE, DB_NAME_SECRET, name.trim());
      return `Database "${name.trim()}" stored (connected to "${probe.database}", ${probe.version}). The URL was not shown.`;
    } catch (err) {
      throw new Error(`Could not connect to the database: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
};

const checkDatabaseTool: McpTool = {
  name: "pg-query_check_database",
  description:
    "Report whether a database is configured for the user, and its name. Never returns the connection URL.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const meta = await getSecretMeta(sub, SERVICE, DB_URL_SECRET);
    if (!meta) return JSON.stringify({ configured: false }, null, 2);
    const name = await getSecret(sub, SERVICE, DB_NAME_SECRET);
    return JSON.stringify({ configured: true, name: name ?? "(unnamed)", updatedAt: meta.updatedAt }, null, 2);
  },
};

const deleteDatabaseTool: McpTool = {
  name: "pg-query_delete_database",
  description: "Remove the stored database (name and connection URL) for the user.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const removedUrl = await deleteSecret(sub, SERVICE, DB_URL_SECRET);
    await deleteSecret(sub, SERVICE, DB_NAME_SECRET);
    return removedUrl ? "The stored database was deleted." : "No database was configured.";
  },
};

// ---- introspection --------------------------------------------------------------------------------

const listTablesTool: McpTool = {
  name: "pg-query_list_tables",
  description:
    "List the target database's tables and columns (from INFORMATION_SCHEMA). Use this to see " +
    "what is available before running pg-query_query.",
  inputSchema: {
    type: "object",
    properties: {
      schema: { type: "string", description: "Schema to list (default 'public')" },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const url = await requireDbUrl(sub);
    const schema = typeof args.schema === "string" && args.schema.trim() !== "" ? args.schema.trim() : "public";
    const tables = await listTables(url, schema);
    return JSON.stringify({ schema, count: tables.length, tables }, null, 2);
  },
};

// ---- query ----------------------------------------------------------------------------------------

const queryTool: McpTool = {
  name: "pg-query_query",
  description:
    "Answer a natural-language request with rows from the target database. The request is " +
    "screened for unsafe intent, the database schema is read from INFORMATION_SCHEMA, the LLM " +
    "writes a single read-only SELECT, the SQL is validated, and it runs in a read-only " +
    "transaction. Returns the columns, up to PG_QUERY_MAX_ROWS rows, and the generated SQL.",
  inputSchema: {
    type: "object",
    properties: {
      request: {
        type: "string",
        description: "What rows to select, in plain language, e.g. 'the 10 most recent orders'",
      },
      schema: { type: "string", description: "Schema to search (default 'public')" },
      llm_tier: { type: "string", description: "models.json LLM tier to use (default 'fast')" },
    },
    required: ["request"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const request = parseRequest(args);
    const tier = parseTier(args);
    const schema = typeof args.schema === "string" && args.schema.trim() !== "" ? args.schema.trim() : "public";

    // Layer 1: screen the natural-language request before it reaches the LLM.
    guardRequest(request);

    const url = await requireDbUrl(sub);

    // Build the schema context from INFORMATION_SCHEMA.
    const tables = await listTables(url, schema);
    if (tables.length === 0) {
      throw new Error(`No tables found in schema "${schema}". Check the database with pg-query_list_tables.`);
    }
    const schemaText = renderSchema(tables);

    // Layer 2: the LLM writes the SQL, forced to a { sql, explanation } shape.
    const generated = await generateQuery({ request, schemaText, tier });

    // Layer 3: validate the generated SQL (single read-only SELECT, no writes/DDL/dangerous calls).
    const guard = validateSelect(generated.sql);
    if (!guard.ok) {
      throw new Error(`Generated SQL was rejected: ${guard.reason}`);
    }

    // Layer 4: run it in a read-only transaction (Postgres refuses any write).
    const result = await runSelect(url, generated.sql);
    return JSON.stringify(
      {
        request,
        sql: generated.sql,
        explanation: generated.explanation,
        columns: result.columns,
        rowCount: result.rowCount,
        truncated: result.truncated,
        rows: result.rows,
      },
      null,
      2,
    );
  },
};

export const pgQueryServer: McpServerDef = {
  name: "pg-query",
  version: "0.1.0",
  tools: [setDatabaseTool, checkDatabaseTool, deleteDatabaseTool, listTablesTool, queryTool],
};
