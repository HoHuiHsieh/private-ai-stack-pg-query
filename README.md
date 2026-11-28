# pg-query

> This directory is a sub-project of [`private-ai-stack`](https://github.com/HoHuiHsieh/private-ai-stack).

Natural-language Postgres queries. A LangChain agent turns a plain-language request into a single
read-only `SELECT`, using the target database's `INFORMATION_SCHEMA` as context, and runs it against
the user's database. The user's connection string is stored through a secure form (never shown back
to the model). Every query is guarded at four layers: the request is screened, the SQL is validated
with a Postgres AST parser, it runs in a `READ ONLY` transaction, and rows are capped.

## Containers

| Service | Role | Ports |
|---|---|---|
| `pg-query` | MCP `/api/mcp/pg-query` (database secret, introspection, and query tools) | none (internal) |

Start: `./start.sh prod pg-query` (or `./start.sh dev pg-query` for hot reload). Start the root stack first.

## Configuration

- **`models.json`** (root, gitignored): the LLM used to write the SQL. The default tier is `fast`
  (the local model); any tier can be chosen per request with the `llm_tier` argument.
- **Env files** (`env/`, created from the `.example` files, never committed):
  - `.env.pg-query`: `MCP_JWKS_URL`, `MCP_JWT_ISSUER`, `MCP_JWT_AUDIENCE`, `OIDC_ISSUER`,
    `APP_PUBLIC_URL`, `AGENT_DATABASE_URL`, `PG_POOL_MAX`, `SECRETS_ENCRYPTION_KEY`,
    `PG_QUERY_LLM_TIER`, `PG_QUERY_MAX_ROWS`, `PG_QUERY_QUERY_TIMEOUT_MS`.

## Secrets

The user's target-database connection string is stored encrypted in the shared `service_secrets`
table (the agent database), keyed by the owner (the Keycloak `sub`) and service `pg-query`. It is set
through the `pg-query_set_database` MCP tool (secure form), never by editing files. The URL is never
shown back to the model.

| Name | Set by | Scope | Purpose |
|---|---|---|---|
| `db_url` | `pg-query_set_database` (secure form) | owner | The target database connection string |
| `db_name` | `pg-query_set_database` (secure form) | owner | A human-readable label for the database |

## Safety

A generated query must pass four independent checks before it runs:

1. **Request guard** (`lib/sql/guard.guardRequest`) — a denylist that rejects a natural-language
   request that clearly asks for a write, DDL, or exfiltration, before it reaches the LLM.
2. **SQL guard** (`lib/sql/guard.validateSelect`) — parses the LLM's SQL with `pg-ast-parser` and
   rejects it unless it is exactly one `SELECT` with no write/DDL node anywhere in the tree (this
   also blocks data-modifying CTEs such as `WITH x AS (DELETE ...) SELECT`) and no dangerous
   function call (e.g. `pg_read_file`).
3. **Read-only transaction** (`lib/sql/target.runSelect`) — the query runs inside
   `BEGIN READ ONLY` with a `statement_timeout`, so Postgres itself refuses any write even if a
   guard were bypassed.
4. **Row cap** — at most `PG_QUERY_MAX_ROWS` rows (default 200) are returned; `truncated` reports whether
   more existed.

## MCP tools

Endpoint: `POST /api/mcp/pg-query` (Keycloak bearer token).

| Tool | Arguments | What it does |
|---|---|---|
| `pg-query_set_database` | none (secure form) | Stores the database name and connection URL (verifies the connection first) |
| `pg-query_check_database` | none | Reports whether a database is set and its name (never the URL) |
| `pg-query_delete_database` | none | Removes the stored database |
| `pg-query_list_tables` | `schema` | Lists the target database's tables and columns from `INFORMATION_SCHEMA` |
| `pg-query_query` | `request`, `schema`, `llm_tier` | Turns a request into a read-only `SELECT` and returns the rows, columns, and the generated SQL |

## Verify

- `docker compose --env-file .env -f services/pg-query/docker-compose.yml ps`
- `pg-query_set_database` stores a connection URL (secure form) and confirms the connection.
- `pg-query_list_tables` returns the target database's tables and columns.
- `pg-query_query` returns rows for a plain-language request; a write/DDL request is blocked.
