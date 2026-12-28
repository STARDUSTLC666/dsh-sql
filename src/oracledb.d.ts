/**
 * Minimal ambient declaration for node-oracledb (thin mode).
 * The full typings live in @types/oracledb; we only declare the module surface
 * consumed by oracle-adapter.ts (which owns the structural connection/pool/result
 * types) and oracledb stays an optional dependency so the plugin still loads
 * when it is not installed.
 */
declare module 'oracledb' {
  const oracledb: {
    createPool(config: Record<string, unknown>): Promise<unknown>
    OUT_FORMAT_ARRAY: number
    STRING: number
    BUFFER: number
    CLOB: number
    NCLOB: number
    BLOB: number
    NUMBER: number
    fetchAsString: number[]
    fetchAsBuffer: number[]
  }
  export = oracledb
}
