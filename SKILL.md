---
name: pg-query
description: Query a Postgres database in plain language with the pg-query MCP service. Use when asked to select rows from tables or a database, list a database's tables and columns, store or manage the target database connection, or run a natural-language SQL query.
---

# pg-query: natural-language Postgres SELECT queries

pg-query is an MCP service (`POST /api/mcp/pg-query`, Keycloak bearer token) that answers plain-language
requests with rows from a Postgres database. A LangChain agent uses the local LLM from `models.json`
(default tier `fast`) to write a single read-only `SELECT`, using the database's `INFORMATION_SCHEMA`
as context. The query is guarded at four layers (request screen, AST validation, read-only
transaction, row cap) before it runs.

## Concepts

- **Target database**: the Postgres database the user wants to query. Its connection string is
  stored per user through a secure form (`pg-query_set_database`) and is never shown back to the model.
- **Schema context**: the tables and columns of the target database, read from
  `INFORMATION_SCHEMA`. This is what the LLM sees when it writes the query, so it uses the real
  table and column names.
- **Read-only guarantee**: only `SELECT` is allowed. Writes, DDL, and dangerous function calls are
  blocked by the SQL guard, and the query runs in a `READ ONLY` transaction as a backstop.

## Workflow

### 1. Store the database (once)

Call `pg-query_set_database`. It opens a secure form asking for:

- `name` — a human-readable label for the database.
- `url` — the connection string, e.g. `postgresql://user:password@host:5432/db`.

The connection is verified before it is stored. The URL is encrypted and never shown back.

```json
{}
```

### 2. See what is available

Call `pg-query_list_tables` to read the target database's tables and columns from `INFORMATION_SCHEMA`:

```json
{ "schema": "public" }
```

The result is `{ schema, count, tables }`, where each table lists its columns with type and
primary-key flag.

### 3. Run a query

Call `pg-query_query` with a plain-language request:

```json
{
  "request": "the 10 most recent orders with the customer name and total",
  "schema": "public",
  "llm_tier": "fast"
}
```

- The request is screened for unsafe intent (a write/DDL request is rejected before the LLM call).
- The schema is read from `INFORMATION_SCHEMA` and given to the LLM.
- The LLM writes a single `SELECT`, forced to a `{ sql, explanation }` shape.
- The SQL is validated (single read-only `SELECT`, no writes/DDL/dangerous calls).
- It runs in a `READ ONLY` transaction; rows are capped at `PG_QUERY_MAX_ROWS`.

The result is `{ request, sql, explanation, columns, rowCount, truncated, rows }`.

### 4. Manage the database

- `pg-query_check_database` — report whether a database is set and its name (never the URL).
- `pg-query_delete_database` — remove the stored database.

## Notes

- The LLM tier defaults to `fast` (the local model). Override per request with `llm_tier`
  (any `models.json` tier name, e.g. `standard`, `premium`).
- The target database is per user: one user's connection string is never visible to another.
- Only `SELECT` is ever run. If a request asks to change data, it is blocked and the user is told.
