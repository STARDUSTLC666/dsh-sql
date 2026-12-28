/**
 * Minimal module declaration for node-oracledb (thin mode).
 * The full typings live in @types/oracledb; we only need the runtime surface
 * used by oracle-adapter.ts, and oracledb stays an optional dependency so the
 * plugin still loads when it is not installed.
 */
declare module 'oracledb' {
  interface OracleColumnMeta {
    name: string
  }
  interface OracleResult {
    rows?: unknown[][]
    metaData?: OracleColumnMeta[]
    rowsAffected?: number
  }
  interface OracleConnection {
    execute(sql: string, values?: unknown[], options?: Record<string, unknown>): Promise<OracleResult>
    break?(): Promise<void>
    commit(): Promise<void>
    rollback(): Promise<void>
    close(): Promise<void>
  }
  interface OraclePool {
    getConnection(): Promise<OracleConnection>
    close(timeout?: number): Promise<void>
  }
  const oracledb: {
    createPool(config: Record<string, unknown>): Promise<OraclePool>
    OUT_FORMAT_ARRAY: number
    STRING: number
    BUFFER: number
    CLOB: number
    NCLOB: number
    BLOB: number
  }
  export = oracledb
}
