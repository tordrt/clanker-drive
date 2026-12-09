// node:sqlite stand-in for the Durable Object SqlStorage subset used by worker/src/auth/store.ts.
import { DatabaseSync } from "node:sqlite";

export function createAuthSql() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  let depth = 0;
  return {
    db,
    exec(query, ...bindings) {
      const stmt = db.prepare(query);
      const rows = stmt.columns().length > 0 ? stmt.all(...bindings) : (stmt.run(...bindings), []);
      return { toArray: () => rows.map((r) => ({ ...r })) };
    },
    transaction(fn) {
      if (depth > 0) return fn();
      depth++;
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
