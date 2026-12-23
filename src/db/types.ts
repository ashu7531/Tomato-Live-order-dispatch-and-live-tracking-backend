export type DbDialect = "postgres" | "sqlite";

export type SqlParam = string | number | boolean | null;

export interface DbQueryExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: SqlParam[]
  ): Promise<T | undefined>;
  execute(sql: string, params?: SqlParam[]): Promise<{ rowCount: number }>;
}

export interface AppDatabase extends DbQueryExecutor {
  readonly dialect: DbDialect;
  withTransaction<T>(fn: (tx: DbQueryExecutor) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}
