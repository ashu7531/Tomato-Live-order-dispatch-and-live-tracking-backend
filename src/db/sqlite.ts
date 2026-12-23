import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppDatabase, DbQueryExecutor, SqlParam } from "./types.js";

const SQLITE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS riders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE,
    capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1),
    active_orders_count INTEGER NOT NULL DEFAULT 0 CHECK (active_orders_count >= 0),
    lat REAL,
    lng REAL,
    last_seen_at TEXT,
    is_online INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    rider_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
    total REAL NOT NULL CHECK (total >= 0),
    currency TEXT NOT NULL DEFAULT 'INR',
    items_json TEXT NOT NULL,
    delivery_lat REAL NOT NULL,
    delivery_lng REAL NOT NULL,
    payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
    idempotency_key TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (customer_id) REFERENCES users(id),
    FOREIGN KEY (restaurant_id) REFERENCES restaurants(id),
    FOREIGN KEY (rider_id) REFERENCES riders(id)
  );

  CREATE TABLE IF NOT EXISTS order_events (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    actor_id TEXT,
    actor_role TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    order_id TEXT NOT NULL,
    amount REAL NOT NULL,
    status TEXT NOT NULL,
    raw_payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS dispatch_jobs (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'ASSIGNED', 'EXHAUSTED', 'FAILED')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_run_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS dispatch_offers (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'SUPERSEDED')),
    distance_km REAL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    responded_at TEXT,
    UNIQUE (order_id, rider_id),
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
    FOREIGN KEY (rider_id) REFERENCES riders(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_riders_online_seen ON riders(is_online, last_seen_at);
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
  CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id);
  CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status ON dispatch_offers(rider_id, status);
  CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_status_next ON dispatch_jobs(status, next_run_at);
`;

/**
 * Converts PostgreSQL positional placeholders ($1, $2, ...) to SQLite "?" placeholders
 * and reorders bound parameters accordingly.
 */
function convertPgSqlToSqlite(
  sql: string,
  params: SqlParam[]
): { sql: string; params: Array<string | number | null> } {
  const ordered: Array<string | number | null> = [];
  const converted = sql.replace(/\$(\d+)/g, (_match, indexStr: string) => {
    const idx = Number(indexStr) - 1;
    const raw = params[idx];
    if (typeof raw === "boolean") {
      ordered.push(raw ? 1 : 0);
    } else {
      ordered.push(raw ?? null);
    }
    return "?";
  });
  return { sql: converted, params: ordered };
}

function makeExecutor(db: DatabaseSync): DbQueryExecutor {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = []
    ): Promise<T[]> {
      const { sql: s, params: p } = convertPgSqlToSqlite(sql, params);
      return db.prepare(s).all(...p) as T[];
    },
    async queryOne<T = Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = []
    ): Promise<T | undefined> {
      const { sql: s, params: p } = convertPgSqlToSqlite(sql, params);
      return db.prepare(s).get(...p) as T | undefined;
    },
    async execute(
      sql: string,
      params: SqlParam[] = []
    ): Promise<{ rowCount: number }> {
      const { sql: s, params: p } = convertPgSqlToSqlite(sql, params);
      const info = db.prepare(s).run(...p);
      return { rowCount: Number(info.changes ?? 0) };
    },
  };
}

export function createSqliteDatabase(dbPath: string): AppDatabase {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SQLITE_SCHEMA_SQL);

  const executor = makeExecutor(db);

  return {
    dialect: "sqlite",
    ...executor,
    async withTransaction<T>(fn: (tx: DbQueryExecutor) => Promise<T>): Promise<T> {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const result = await fn(executor);
        db.exec("COMMIT;");
        return result;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    },
    async ping(): Promise<boolean> {
      try {
        db.prepare("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    },
    async close(): Promise<void> {
      db.close();
    },
  };
}
