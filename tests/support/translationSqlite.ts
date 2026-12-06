import { createRequire } from "node:module";
import type {
  D1Database,
  D1PreparedStatement,
} from "../../src/cloudflare/types.ts";

type SQLValue = string | number | null;
// The repo's Node type definitions predate node:sqlite. Deno's runtime still
// provides it; the adapter only needs this small subset of the test API.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    close(): void;
    prepare(sql: string): {
      get(...values: SQLValue[]): unknown;
      all(...values: SQLValue[]): unknown[];
      run(...values: SQLValue[]): { changes: number | bigint };
    };
  };
};

// Test-only adapter. Execute the production SQL and actual D1 migration, but
// expose D1's asynchronous query methods and change-count shape.
export function openTranslationTestDb() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(Deno.readTextFileSync(
    new URL("../../apps/api/migrations/0002_translations.sql", import.meta.url),
  ));
  const db: D1Database = {
    prepare(query) {
      const stmt = sql.prepare(query);
      function withValues(values: SQLValue[]): D1PreparedStatement {
        return {
          bind: (...next) => withValues(next as SQLValue[]),
          first<T>() {
            return Promise.resolve(
              (stmt.get(...values) as T | undefined) ?? null,
            );
          },
          all<T>() {
            return Promise.resolve({ results: stmt.all(...values) as T[] });
          },
          run() {
            return Promise.resolve({
              success: true,
              meta: { changes: Number(stmt.run(...values).changes) },
            });
          },
        };
      }
      return withValues([]);
    },
  };
  return { db, sql, close: () => sql.close() };
}
