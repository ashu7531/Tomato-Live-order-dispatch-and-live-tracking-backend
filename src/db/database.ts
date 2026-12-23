import type { AppConfig } from "../config/env.js";
import { createPostgresDatabase } from "./postgres.js";
import { createSqliteDatabase } from "./sqlite.js";
import type { AppDatabase, DbQueryExecutor, DbDialect, SqlParam } from "./types.js";

export type { AppDatabase, DbQueryExecutor, DbDialect, SqlParam };

/**
 * Selects PostgreSQL when DATABASE_URL is configured (production / Docker).
 * Falls back to built-in SQLite for zero-daemon local unit tests.
 */
export async function createDatabase(config: AppConfig): Promise<AppDatabase> {
  if (config.DATABASE_URL) {
    return createPostgresDatabase(config.DATABASE_URL);
  }
  return createSqliteDatabase(config.DB_PATH);
}
