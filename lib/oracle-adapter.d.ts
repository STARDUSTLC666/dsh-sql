import type { ColumnInfo, DatabaseAdapter, ExecOptions, QueryOptions, QueryResult, TableSchemaDetail } from './adapters.js';
import type { SqlConnectionConfig } from './config.js';
/** Minimal structural typings for node-oracledb (optional peer, thin mode). */
interface OracleColumnMeta {
    name: string;
}
interface OracleResult {
    rows?: unknown[][];
    metaData?: OracleColumnMeta[];
    rowsAffected?: number;
}
interface OracleConnection {
    execute(sql: string, values?: unknown[], options?: Record<string, unknown>): Promise<OracleResult>;
    break?(): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
    close(options?: {
        drop: boolean;
    }): Promise<void>;
}
interface OraclePool {
    getConnection(): Promise<OracleConnection>;
    close(timeout?: number): Promise<void>;
}
interface OracleModule {
    createPool(config: Record<string, unknown>): Promise<OraclePool>;
    OUT_FORMAT_ARRAY: number;
    thin: boolean;
    STRING: object;
    BUFFER: object;
    CLOB: object;
    NCLOB: object;
    BLOB: object;
    NUMBER: object;
}
export { oracleEndpoint as oracleConnectString } from './config.js';
/** Oracle 适配器（node-oracledb thin 连接池，按需动态导入驱动）。 */
export declare class OracleAdapter implements DatabaseAdapter {
    private connection;
    private readOnly;
    private loadDriver;
    engine: "oracle";
    private poolPromise;
    private driver;
    constructor(connection: SqlConnectionConfig, readOnly?: boolean, loadDriver?: () => Promise<OracleModule>);
    private getPool;
    private withSignalConnection;
    private executeOptions;
    /** Internal helper: run one statement, return raw result. Accepts string or {sql, values}. */
    private runSingle;
    listTables(signal?: AbortSignal, schema?: string): Promise<string[]>;
    describeTable(table: string, signal?: AbortSignal): Promise<ColumnInfo[]>;
    describeTableDetail(table: string, signal?: AbortSignal): Promise<TableSchemaDetail>;
    query(sql: string, limit?: number, signal?: AbortSignal, options?: QueryOptions): Promise<QueryResult>;
    exec(sql: string, signal?: AbortSignal, options?: ExecOptions): Promise<number>;
    ping(signal?: AbortSignal): Promise<void>;
    close(): Promise<void>;
}
