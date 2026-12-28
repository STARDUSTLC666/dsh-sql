/**
 * Oracle adapter (node-oracledb THIN mode — no Oracle Instant Client required).
 * Interface mirrors MysqlAdapter: listTables / describeTable / describeTableDetail /
 * query / exec / ping / close.
 *
 * Read-only guarantee for sql_query: every query() runs inside
 * `SET TRANSACTION READ ONLY` and is rolled back afterwards.
 * Bind syntax is Oracle positional: :1, :2, ...
 *
 * @module dsh-sql/oracle-adapter
 */
import { parseTableRef } from './config.js';
import { splitSqlStatements } from './sql-lexer.js';
let oracleModule;
let oracleModulePromise;
async function loadOracle() {
    if (oracleModule !== undefined)
        return oracleModule;
    if (oracleModulePromise === undefined) {
        oracleModulePromise = import('oracledb')
            .then((mod) => {
            oracleModule = (mod.default ?? mod);
            return oracleModule;
        })
            .catch((error) => {
            oracleModulePromise = undefined;
            throw error;
        });
    }
    return await oracleModulePromise;
}
const SYSTEM_SCHEMAS = [
    'SYS', 'SYSTEM', 'XDB', 'MDSYS', 'CTXSYS', 'ORDSYS', 'ORDDATA', 'ORDPLUGINS',
    'OUTLN', 'DBSNMP', 'APPQOSSYS', 'WMSYS', 'EXFSYS', 'OLAPSYS', 'LBACSYS',
    'DVSYS', 'AUDSYS', 'GSMADMIN_INTERNAL', 'OJVMSYS', 'DBSFWUSER', 'REMOTE_SCHEDULER_AGENT',
    'SYSBACKUP', 'SYSDG', 'SYSKM', 'SYSRAC', 'XS$NULL', 'APEX_040200', 'FLOWS_FILES',
];
function validTimeoutMs(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
function abortReason(signal) {
    if (signal.reason !== undefined)
        return signal.reason;
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
}
function toJs(value) {
    if (value === undefined)
        return null;
    return value;
}
/** Oracle 连接池配置（导出以便测试断言，不含连接）。 */
export function oracleConnectString(connection) {
    const service = connection.database !== '' ? connection.database : connection.user ?? '';
    return `${connection.host}:${connection.port}/${service}`;
}
/** Oracle 适配器（node-oracledb thin 连接池，按需动态导入驱动）。 */
export class OracleAdapter {
    connection;
    readOnly;
    engine = 'oracle';
    pool;
    poolPromise;
    constructor(connection, readOnly = false) {
        this.connection = connection;
        this.readOnly = readOnly;
    }
    async getPool() {
        if (this.pool !== undefined)
            return this.pool;
        if (this.poolPromise === undefined) {
            this.poolPromise = loadOracle().then(async (oracledb) => {
                if (this.pool !== undefined)
                    return this.pool;
                const pool = await oracledb.createPool({
                    user: this.connection.user,
                    password: this.connection.password,
                    connectString: oracleConnectString(this.connection),
                    poolMin: 1,
                    poolMax: 4,
                    poolIncrement: 1,
                    poolTimeout: 300,
                    homogeneous: true,
                });
                this.pool = pool;
                return pool;
            }).catch((error) => {
                this.poolPromise = undefined;
                throw error;
            });
        }
        return await this.poolPromise;
    }
    async withSignalConnection(signal, work) {
        signal?.throwIfAborted();
        const pool = this.pool ?? await this.getPool();
        let acquired = false;
        let connection;
        const acquire = pool.getConnection();
        const abortAcquire = (async () => {
            if (signal === undefined) {
                await new Promise(() => { }); // never resolves — no abort without a signal
            }
            await new Promise((resolve) => {
                const onAbort = () => resolve();
                if (signal.aborted)
                    resolve();
                else
                    signal.addEventListener('abort', onAbort, { once: true });
            });
            throw abortReason(signal);
        })();
        try {
            connection = await Promise.race([acquire, abortAcquire]);
            acquired = true;
        }
        finally {
            if (!acquired) {
                void acquire.then((conn) => void conn.close().catch(() => { })).catch(() => { });
            }
        }
        let destroyed = false;
        const discard = () => {
            if (destroyed)
                return;
            destroyed = true;
            void connection.break?.().catch(() => { }).then(() => connection.close().catch(() => { }));
        };
        const aborted = new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
                discard();
                reject(abortReason(signal));
            }, { once: true });
        });
        try {
            signal?.throwIfAborted();
            return await Promise.race([work(connection, discard, () => destroyed), aborted]);
        }
        finally {
            if (!destroyed && acquired) {
                try {
                    await connection.close();
                }
                catch {
                    // ignore release errors
                }
            }
        }
    }
    async withReadOnlyConnection(signal, work) {
        return await this.withSignalConnection(signal, async (connection, discard, isDiscarded) => {
            let inTransaction = false;
            let hasPrimaryError = false;
            try {
                try {
                    await connection.execute('SET TRANSACTION READ ONLY');
                    inTransaction = true;
                }
                catch (error) {
                    discard();
                    throw error;
                }
                return await work(connection, discard, isDiscarded);
            }
            catch (error) {
                hasPrimaryError = true;
                throw error;
            }
            finally {
                if (inTransaction && !isDiscarded()) {
                    try {
                        await connection.execute('ROLLBACK');
                    }
                    catch (rollbackError) {
                        discard();
                        if (!hasPrimaryError)
                            throw rollbackError;
                    }
                }
            }
        });
    }
    executeOptions(extra) {
        const oracledb = oracleModule;
        const options = { outFormat: oracledb.OUT_FORMAT_ARRAY };
        if (oracledb !== undefined) {
            options.fetchInfo = {
                [oracledb.CLOB]: { type: oracledb.STRING },
                [oracledb.NCLOB]: { type: oracledb.STRING },
                [oracledb.BLOB]: { type: oracledb.BUFFER },
            };
        }
        return { ...options, ...extra };
    }
    /** Internal helper: run one statement, return raw result. Accepts string or {sql, values}. */
    async runSingle(sqlOrObj, signal) {
        const sql = typeof sqlOrObj === 'string' ? sqlOrObj : sqlOrObj.sql;
        const values = typeof sqlOrObj === 'string' ? [] : (sqlOrObj.values ?? []);
        return await this.withSignalConnection(signal, async (connection) => await connection.execute(sql, values, this.executeOptions()));
    }
    async listTables(signal, schema) {
        const owner = typeof schema === 'string' && schema.trim() !== '' ? schema.trim().toUpperCase() : undefined;
        const params = [];
        let sql = `SELECT owner, table_name FROM all_tables
                 WHERE owner NOT IN (${SYSTEM_SCHEMAS.map((_, i) => ':' + (i + 1)).join(', ')})`;
        params.push(...SYSTEM_SCHEMAS);
        if (owner !== undefined) {
            sql += ' AND owner = :' + (params.length + 1);
            params.push(owner);
        }
        sql += ' ORDER BY owner, table_name';
        const result = await this.runSingle({ sql, values: params }, signal);
        const rows = result.rows ?? [];
        const currentUser = (this.connection.user ?? '').toUpperCase();
        return rows.map(([ownerName, tableName]) => ownerName === currentUser
            ? String(tableName)
            : `${String(ownerName)}.${String(tableName)}`);
    }
    async describeTable(table, signal) {
        const ref = parseTableRef(table, '表名');
        const owner = (ref.schema ?? this.connection.user ?? '').toUpperCase();
        const tableName = ref.table.toUpperCase();
        const result = await this.runSingle({
            sql: `SELECT c.COLUMN_NAME, c.DATA_TYPE,
                   CASE WHEN c.DATA_TYPE IN ('VARCHAR2','NVARCHAR2','CHAR','NCHAR','RAW')
                        THEN c.DATA_TYPE || '(' || c.DATA_LENGTH || ')'
                        WHEN c.DATA_TYPE = 'NUMBER' AND c.DATA_PRECISION IS NOT NULL
                        THEN 'NUMBER(' || c.DATA_PRECISION || ',' || c.DATA_SCALE || ')'
                        ELSE c.DATA_TYPE END,
                   c.NULLABLE, c.DATA_DEFAULT, cc.COMMENTS
              FROM all_tab_columns c
              LEFT JOIN all_col_comments cc
                ON cc.OWNER = c.OWNER AND cc.TABLE_NAME = c.TABLE_NAME AND cc.COLUMN_NAME = c.COLUMN_NAME
             WHERE c.OWNER = :1 AND c.TABLE_NAME = :2
             ORDER BY c.COLUMN_ID`,
            values: [owner, tableName],
        }, signal);
        const pk = await this.runSingle({
            sql: `SELECT cols.COLUMN_NAME
              FROM all_constraints cons
              JOIN all_cons_columns cols
                ON cols.OWNER = cons.OWNER AND cols.CONSTRAINT_NAME = cons.CONSTRAINT_NAME
             WHERE cons.OWNER = :1 AND cons.TABLE_NAME = :2 AND cons.CONSTRAINT_TYPE = 'P'`,
            values: [owner, tableName],
        }, signal);
        const pkColumns = new Set((pk.rows ?? []).map((row) => String(row[0])));
        const rows = result.rows ?? [];
        if (rows.length === 0) {
            // Table may exist but with different case / belong to another schema — surface empty.
            return [];
        }
        return rows.map(([name, dataType, fullType, nullable, dataDefault, comment]) => ({
            name: String(name),
            type: String(fullType ?? dataType ?? ''),
            notNull: String(nullable ?? 'Y').toUpperCase() === 'N',
            primaryKey: pkColumns.has(String(name)),
            defaultValue: dataDefault === null || dataDefault === undefined ? null : String(dataDefault).trim(),
            comment: typeof comment === 'string' && comment !== '' ? comment : null,
        }));
    }
    async describeTableDetail(table, signal) {
        const ref = parseTableRef(table, '表名');
        const owner = (ref.schema ?? this.connection.user ?? '').toUpperCase();
        const tableName = ref.table.toUpperCase();
        const columns = await this.describeTable(table, signal);
        if (columns.length === 0) {
            return {
                table: ref.table,
                ...(ref.schema !== undefined ? { schema: ref.schema } : {}),
                comment: null,
                columns: [],
                indexes: [],
                foreignKeys: [],
            };
        }
        const [indexResult, fkResult, commentResult] = await Promise.all([
            this.runSingle({
                sql: `SELECT ix.INDEX_NAME, ix.UNIQUENESS, ic.COLUMN_NAME, ic.COLUMN_POSITION
                FROM all_indexes ix
                JOIN all_ind_columns ic
                  ON ic.INDEX_OWNER = ix.OWNER AND ic.INDEX_NAME = ix.INDEX_NAME
               WHERE ix.OWNER = :1 AND ix.TABLE_NAME = :2
               ORDER BY ix.INDEX_NAME, ic.COLUMN_POSITION`,
                values: [owner, tableName],
            }, signal),
            this.runSingle({
                sql: `SELECT cc.COLUMN_NAME, r.TABLE_NAME, rc.COLUMN_NAME
                FROM all_constraints cons
                JOIN all_cons_columns cc
                  ON cc.OWNER = cons.OWNER AND cc.CONSTRAINT_NAME = cons.CONSTRAINT_NAME
                JOIN all_constraints r
                  ON r.OWNER = cons.OWNER AND r.CONSTRAINT_NAME = cons.R_CONSTRAINT_NAME
                JOIN all_cons_columns rc
                  ON rc.OWNER = r.OWNER AND rc.CONSTRAINT_NAME = r.CONSTRAINT_NAME
               WHERE cons.OWNER = :1 AND cons.TABLE_NAME = :2 AND cons.CONSTRAINT_TYPE = 'R'
               ORDER BY cc.CONSTRAINT_NAME, cc.POSITION`,
                values: [owner, tableName],
            }, signal),
            this.runSingle({
                sql: 'SELECT COMMENTS FROM all_tab_comments WHERE OWNER = :1 AND TABLE_NAME = :2',
                values: [owner, tableName],
            }, signal),
        ]);
        const indexMap = new Map();
        for (const [name, uniqueness, colName, position] of indexResult.rows ?? []) {
            const keyName = String(name ?? '');
            if (keyName === '')
                continue;
            const entry = indexMap.get(keyName) ?? { unique: String(uniqueness ?? '').toUpperCase() === 'UNIQUE', cols: [] };
            entry.cols.push({ seq: Number(position ?? 0), col: String(colName ?? '<expr>') });
            indexMap.set(keyName, entry);
        }
        const indexes = [...indexMap.entries()].map(([name, info]) => ({
            name,
            unique: info.unique,
            columns: info.cols.sort((a, b) => a.seq - b.seq).map((item) => item.col),
        }));
        const foreignKeys = (fkResult.rows ?? []).map(([column, refTable, refColumn]) => ({
            column: String(column ?? ''),
            refTable: String(refTable ?? ''),
            refColumn: String(refColumn ?? ''),
        }));
        const rawComment = commentResult.rows?.[0]?.[0];
        const comment = typeof rawComment === 'string' && rawComment !== '' ? rawComment : null;
        return {
            table: ref.table,
            ...(ref.schema !== undefined ? { schema: ref.schema } : {}),
            comment,
            columns,
            indexes,
            foreignKeys,
        };
    }
    async query(sql, limit, signal, options) {
        const params = options?.params;
        const timeout = validTimeoutMs(options?.timeoutMs);
        return await this.withReadOnlyConnection(signal, async (connection) => {
            const execOptions = this.executeOptions({
                maxRows: limit !== undefined && limit > 0 ? limit : 100000,
            });
            const binds = params !== undefined && params.length > 0 ? params : [];
            const run = connection.execute(sql, binds, execOptions);
            const result = timeout !== undefined
                ? await Promise.race([
                    run,
                    new Promise((_resolve, reject) => setTimeout(() => {
                        void connection.break?.().catch(() => { });
                        reject(new Error('Oracle query timed out after ' + timeout + ' ms.'));
                    }, timeout)),
                ])
                : await run;
            const columns = (result.metaData ?? []).map((meta) => String(meta.name));
            const rows = (result.rows ?? []).map((row) => row.map(toJs));
            return { columns, rows };
        });
    }
    async exec(sql, signal, options) {
        if (this.readOnly)
            throw new Error('当前配置 readOnly=true，禁止写入数据库。');
        signal?.throwIfAborted();
        const stmts = splitSqlStatements(sql, 'oracle');
        if (stmts.length === 0)
            return 0;
        const params = options?.params;
        if (params !== undefined && params.length > 0 && stmts.length > 1) {
            throw new Error('带参数（params）的 sql_exec 仅支持单条语句。');
        }
        return await this.withSignalConnection(signal, async (connection) => {
            let total = 0;
            try {
                for (const stmt of stmts) {
                    signal?.throwIfAborted();
                    const result = await connection.execute(stmt, params ?? [], this.executeOptions({ autoCommit: false }));
                    total += Number(result.rowsAffected ?? 0);
                }
                await connection.commit();
                return total;
            }
            catch (error) {
                try {
                    await connection.rollback();
                }
                catch {
                    // ignore
                }
                throw error;
            }
        });
    }
    async ping(signal) {
        await this.runSingle('SELECT 1 FROM DUAL', signal);
    }
    async close() {
        const pending = this.poolPromise;
        this.poolPromise = undefined;
        const pool = this.pool ?? (pending ? await pending.catch(() => undefined) : undefined);
        this.pool = undefined;
        if (pool !== undefined) {
            try {
                await pool.close(0);
            }
            catch {
                try {
                    await pool.close(10);
                }
                catch {
                    // ignore
                }
            }
        }
    }
}
