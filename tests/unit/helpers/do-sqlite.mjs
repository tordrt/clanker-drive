// Runs the real ClankerDriveDO on node:sqlite, standing in for the Durable Object storage subset it
// uses (ctx.storage.sql, transactionSync, blockConcurrencyWhile). No R2: every version is inline.
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }
    return nextResolve(specifier, context);
  },
});

const { ClankerDriveDO } = await import("../../../worker/src/drive-do.ts");

function createSqlStorage(db) {
  return {
    exec(query, ...bindings) {
      // DO SqlStorage accepts several statements in one exec() when there are no bindings.
      if (bindings.length === 0 && query.split(";").filter((s) => s.trim()).length > 1) {
        db.exec(query);
        return Object.assign([][Symbol.iterator](), { toArray: () => [] });
      }
      const stmt = db.prepare(query);
      const rows = stmt.columns().length > 0 ? stmt.all(...bindings).map((r) => ({ ...r })) : (stmt.run(...bindings), []);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows });
    },
    get databaseSize() {
      return 0;
    },
  };
}

export function createTestDrive(env = {}) {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  const storage = {
    sql: createSqlStorage(db),
    transactionSync(fn) {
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
  const ctx = {
    storage,
    blockConcurrencyWhile(fn) {
      return fn();
    },
    getWebSockets() {
      return [];
    },
    waitUntil() {},
  };
  return { drive: new ClankerDriveDO(ctx, env), db };
}
