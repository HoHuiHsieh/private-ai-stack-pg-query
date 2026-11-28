import { createAgent, providerStrategy } from "langchain";
import { buildModel } from "./model";

/**
 * Turns a natural-language request into a single read-only Postgres SELECT.
 *
 * The model is given the target database's schema (from INFORMATION_SCHEMA) as context and
 * is forced, via providerStrategy, to answer with a JSON object of the form
 *   { "sql": "SELECT ...", "explanation": "..." }
 * The returned SQL is then validated by lib/sql/guard.validateSelect before it may run.
 */

const SYSTEM_PROMPT =
  "You write read-only PostgreSQL SELECT queries. You are given the database's tables and columns. " +
  "Given the user's request, produce exactly one SELECT statement that answers it. " +
  "Rules: " +
  "1. Only SELECT. Never INSERT, UPDATE, DELETE, DROP, ALTER, CREATE, TRUNCATE, COPY, or any DDL or write. " +
  "2. Reference only the tables and columns that exist in the provided schema. " +
  "3. Keep the query simple and safe; add a LIMIT if the user did not specify a count. " +
  "4. Do not use functions that write or that access the filesystem. " +
  "5. Return only the JSON object with the keys 'sql' and 'explanation'. No commentary outside the JSON.";

/** A JSON Schema object (the shape providerStrategy accepts). */
type JsonSchemaFormat = {
  type: "null" | "boolean" | "object" | "array" | "number" | "string" | "integer";
  description?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
};

/** The shape the model must return (providerStrategy). */
const QUERY_META: JsonSchemaFormat = {
  type: "object",
  description: "A read-only SELECT query and a short explanation.",
  properties: {
    sql: { type: "string", description: "A single PostgreSQL SELECT statement." },
    explanation: { type: "string", description: "One sentence describing what the query returns." },
  },
  required: ["sql"],
  additionalProperties: false,
};

export type GeneratedQuery = {
  sql: string;
  explanation?: string;
};

/** Generates a read-only SELECT for the request, given the schema text as context. */
export async function generateQuery(opts: {
  request: string;
  schemaText: string;
  tier?: string;
}): Promise<GeneratedQuery> {
  const model = buildModel(opts.tier ?? "fast");
  const agent = createAgent({
    model,
    responseFormat: providerStrategy(QUERY_META),
  });
  const result = await agent.invoke({
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `Database schema:\n${opts.schemaText}\n\nRequest: ${opts.request}` },
    ],
  });
  const response = (result as { structuredResponse?: unknown }).structuredResponse as
    | { sql?: unknown; explanation?: unknown }
    | undefined;
  if (!response || typeof response.sql !== "string" || response.sql.trim() === "") {
    throw new Error("The model did not return a SQL query");
  }
  return {
    sql: response.sql.trim(),
    explanation: typeof response.explanation === "string" ? response.explanation : undefined,
  };
}
