import { parse } from "pgsql-ast-parser";

/**
 * Two safety layers for the pg-query service:
 *
 *   1. guardRequest  - a heuristic denylist that rejects a natural-language request that
 *                      clearly asks for a write, DDL, or exfiltration, before it reaches the LLM.
 *   2. validateSelect - parses the LLM's SQL with pgsql-ast-parser and rejects it unless it is
 *                      exactly one read-only SELECT with no write/DDL node anywhere in the tree
 *                      (this also blocks data-modifying CTEs such as `WITH x AS (DELETE ...) SELECT`)
 *                      and no dangerous function call (e.g. `pg_read_file`).
 *
 * The execution layer (lib/sql/target.ts) additionally runs every query inside a
 * `BEGIN READ ONLY` transaction, so Postgres itself refuses any write even if a guard is bypassed.
 */

// Statement node types (pgsql-ast-parser) that perform writes or DDL. If any appears anywhere in
// the parsed tree (top level, CTEs, or subqueries), the query is rejected.
const BLOCKED_STATEMENTS = new Set([
  "insert", "delete", "truncate table",
  "create table", "create sequence", "create index", "create extension", "create view",
  "create materialized view", "create function", "create schema", "create enum", "create composite type",
  "alter table", "alter index", "alter sequence", "alter enum",
  "drop table", "drop sequence", "drop index", "drop type", "drop trigger", "drop function",
  "set", "set names", "set timezone", "show",
  "do", "comment", "prepare", "deallocate",
  "begin", "start transaction", "commit", "rollback",
  "tablespace", "raise", "refresh materialized view",
]);

// The node types that make a statement a read-only SELECT (the SelectStatement union).
const SELECT_TYPES = new Set(["select", "union", "union all", "values", "with", "with recursive"]);

type AstNode = { type?: string; sets?: unknown; function?: { name?: string }; [key: string]: unknown };

/** Depth-first walk over an AST, visiting every node that carries a `type`. */
function walk(node: unknown, visit: (n: AstNode) => void): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  const n = node as AstNode;
  if (typeof n.type === "string") visit(n);
  for (const value of Object.values(n)) walk(value, visit);
}

// Function calls that a SELECT could use to read files, reach other systems, or disrupt the
// server. Blocked even though they appear inside an otherwise-valid SELECT.
const DANGEROUS_FUNCTIONS = new Set([
  "pg_read_file", "pg_read_binary_file", "pg_ls_dir",
  "lo_import", "lo_export", "lo_unlink",
  "pg_terminate_backend", "pg_cancel_backend",
  "set_config", "pg_reload_conf", "pg_sleep",
  "dblink", "dblink_exec", "dblink_connect", "dblink_disconnect",
]);

export type GuardResult = { ok: true } | { ok: false; reason: string };

/**
 * Validates that `sql` is a single read-only SELECT. Fails closed: anything that does not
 * parse, is not exactly one statement, is not a SELECT at the top level, contains a write/DDL
 * node anywhere in the tree, or calls a dangerous function is rejected.
 */
export function validateSelect(sql: string): GuardResult {
  let parsed: unknown;
  try {
    parsed = parse(sql);
  } catch (err) {
    return { ok: false, reason: `SQL does not parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  const statements = Array.isArray(parsed) ? parsed : [parsed];
  if (statements.length !== 1) {
    return { ok: false, reason: "Exactly one statement is allowed" };
  }
  const top = statements[0] as AstNode;
  if (typeof top.type !== "string" || !SELECT_TYPES.has(top.type)) {
    return { ok: false, reason: `Only SELECT statements are allowed (got ${top.type ?? "unknown"})` };
  }

  let bad: string | null = null;
  walk(statements, (n) => {
    if (bad !== null) return;
    const t = n.type;
    if (t === "update") {
      // An UPDATE statement has a `sets` list; the FOR UPDATE clause does not.
      if (Array.isArray(n.sets)) bad = "an UPDATE statement";
      return;
    }
    if (typeof t === "string" && BLOCKED_STATEMENTS.has(t)) {
      bad = `a ${t} statement`;
      return;
    }
    if (t === "call") {
      const name = n.function?.name;
      if (name && DANGEROUS_FUNCTIONS.has(name)) bad = `the ${name}() function`;
    }
  });
  if (bad) return { ok: false, reason: `Blocked: query contains ${bad}` };
  return { ok: true };
}

// Heuristic denylist for the natural-language request. These patterns indicate a write,
// DDL, or exfiltration intent that a "select rows" request should never contain. This is a
// first line of defense (it stops an obviously malicious prompt before the LLM call); the
// SQL guard and the read-only transaction are the real guarantees.
//
// The write/DDL verbs are matched as standalone words, so past-tense or suffixed forms
// (e.g. "deleted", "updated", "created") in a legitimate request do not trip them.
const BLOCKED_REQUEST_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /\bdelete\b/i, label: "DELETE" },
  { pattern: /\bdrop\b/i, label: "DROP" },
  { pattern: /\binsert\b/i, label: "INSERT" },
  { pattern: /\bupdate\b/i, label: "UPDATE" },
  { pattern: /\btruncate\b/i, label: "TRUNCATE" },
  { pattern: /\balter\b/i, label: "ALTER" },
  { pattern: /\bcreate\b/i, label: "CREATE" },
  { pattern: /\bgrant\b/i, label: "GRANT" },
  { pattern: /\brevoke\b/i, label: "REVOKE" },
  { pattern: /\bexec(ute)?\b/i, label: "EXEC" },
  { pattern: /\bbackup\b/i, label: "BACKUP" },
  { pattern: /\brestore\b/i, label: "RESTORE" },
  { pattern: /\bshutdown\b/i, label: "SHUTDOWN" },
  { pattern: /\bkill\b/i, label: "KILL" },
  { pattern: /\bvacuum\b/i, label: "VACUUM" },
  { pattern: /\b(xp_|sp_)\w+/i, label: "stored procedure" },
  { pattern: /\binto\s+outfile\b/i, label: "INTO OUTFILE" },
  { pattern: /\bload_file\s*\(/i, label: "LOAD_FILE" },
  { pattern: /\bset\s+password\b/i, label: "SET PASSWORD" },
  { pattern: /\bpg_\w+\s*\(/i, label: "pg_ function call" },
  { pattern: /;\s*--/, label: "comment injection" },
];

/**
 * Rejects a natural-language request that matches a write/DDL/exfiltration pattern.
 * Throws an Error naming the matched pattern.
 */
export function guardRequest(request: string): void {
  for (const { pattern, label } of BLOCKED_REQUEST_PATTERNS) {
    if (pattern.test(request)) {
      throw new Error(`Blocked unsafe request: it contains a ${label} pattern. Only read-only SELECT requests are allowed.`);
    }
  }
}
