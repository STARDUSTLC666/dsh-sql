import type { ColumnInfo, DatabaseAdapter, ExecOptions, QueryOptions, QueryResult, TableSchemaDetail } from './adapters.js';
import type { SqlConnectionConfig } from './config.js';
/** Oracle 连接池配置（导出以便测试断言，不含连接）。 */
export declare function oracleConnectString(connection: SqlConnectionConfig): string;
/** Oracle 适配器（node-oracledb thin 连接池，按需动态导入驱动）。 */
export declare class OracleAdapter implements DatabaseAdapter {
    private connection;
    private readOnly;
    engine: "oracle";
    private pool;
    private poolPromise;
    constructor(connection: SqlConnectionConfig, readOnly?: boolean);
    private getPool;
    private withSignalConnection;
    private withReadOnlyConnection;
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
