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
import { randomUUID } from 'node:crypto'
import { parseTableRef, oracleEndpoint } from './config.js'
import { assertReadQuery, splitSqlStatements } from './sql-lexer.js'
import type {
  ColumnInfo,
  DatabaseAdapter,
  ExecOptions,
  ForeignKeyInfo,
  IndexInfo,
  QueryOptions,
  QueryResult,
  TableSchemaDetail,
} from './adapters.js'
import type { SqlConnectionConfig } from './config.js'

/** Minimal structural typings for node-oracledb (optional peer, thin mode). */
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
  close(options?: { drop: boolean }): Promise<void>
}
interface OraclePool {
  getConnection(): Promise<OracleConnection>
  close(timeout?: number): Promise<void>
}
interface OracleModule {
  createPool(config: Record<string, unknown>): Promise<OraclePool>
  OUT_FORMAT_ARRAY: number
  thin: boolean
  STRING: object
  BUFFER: object
  CLOB: object
  NCLOB: object
  BLOB: object
  NUMBER: object
}

class OracleConfigError extends Error {}

async function loadOracle(): Promise<OracleModule> {
  try {
    const mod = await import('oracledb')
    return (mod.default ?? mod) as OracleModule
  } catch {
    throw new OracleConfigError('无法加载可选驱动 oracledb，请安装 oracledb 6.x 后重试。')
  }
}

const SYSTEM_SCHEMAS = [
  'SYS', 'SYSTEM', 'XDB', 'MDSYS', 'CTXSYS', 'ORDSYS', 'ORDDATA', 'ORDPLUGINS',
  'OUTLN', 'DBSNMP', 'APPQOSSYS', 'WMSYS', 'EXFSYS', 'OLAPSYS', 'LBACSYS',
  'DVSYS', 'AUDSYS', 'GSMADMIN_INTERNAL', 'OJVMSYS', 'DBSFWUSER', 'REMOTE_SCHEDULER_AGENT',
  'SYSBACKUP', 'SYSDG', 'SYSKM', 'SYSRAC', 'XS$NULL', 'APEX_040200', 'FLOWS_FILES',
]

// Driver diagnostics can include the connect descriptor and user-controlled
// fields. Return only the public error code, never the underlying exception.
function safeError(error: unknown): Error {
  if (error instanceof OracleConfigError) return error
  const code = error instanceof Error ? /\b(?:ORA|NJS|DPI)-[0-9]{3,6}\b/.exec(error.message)?.[0] : undefined
  return new Error('Oracle 操作失败' + (code ? ' (' + code + ')' : '') + '，请核对连接、权限或 SQL。')
}

function toJs(value: unknown): unknown {
  if (value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) {
    if (value.byteLength <= 256) {
      return '0x' + Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')
    }
    const previewLen = Math.min(64, value.byteLength)
    const hexPrefix = Buffer.from(value.buffer, value.byteOffset, previewLen).toString('hex')
    return '<BLOB ' + value.byteLength + ' bytes, hex: 0x' + hexPrefix + '...>'
  }
  return value
}

export { oracleEndpoint as oracleConnectString } from './config.js'

/** Oracle 适配器（node-oracledb thin 连接池，按需动态导入驱动）。 */
export class OracleAdapter implements DatabaseAdapter {
  engine = 'oracle' as const
  private poolPromise: Promise<OraclePool> | undefined
  private driver: OracleModule | undefined
  constructor(
    private connection: SqlConnectionConfig,
    private readOnly = false,
    private loadDriver: () => Promise<OracleModule> = loadOracle,
  ) {}
  private getPool(): Promise<OraclePool> {
    if (this.poolPromise === undefined) {
      const connectString = oracleEndpoint(this.connection)
      this.poolPromise = this.loadDriver().then(async driver => {
        if (!driver.thin) throw new OracleConfigError('Oracle 仅支持 Thin 模式。')
        this.driver = driver
        return driver.createPool({
          poolAlias: 'dsh-sql-' + randomUUID(),
          user: this.connection.user,
          password: this.connection.password,
          connectString,
          poolMin: 0,
          poolMax: 4,
          poolIncrement: 1,
          poolTimeout: 300,
          homogeneous: true,
        })
      }).catch(error => {
        this.poolPromise = undefined
        throw error
      })
    }
    return this.poolPromise
  }

  private async withSignalConnection<T>(
    signal: AbortSignal | undefined,
    work: (connection: OracleConnection, active: AbortSignal) => Promise<T>,
    timeoutMs?: number,
    writing = false,
  ): Promise<T> {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const timer = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error('Oracle operation timed out.')), timeoutMs)
      : undefined
    let current: OracleConnection | undefined
    let interrupt: Promise<void> | undefined
    let rejectAbort: (reason: unknown) => void
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    const onAbort = (): void => {
      // Break first: rollback cannot interrupt a statement already in progress.
      if (current) {
        const connection = current
        interrupt = (async () => { await connection.break?.() })().catch(() => {})
      }
      rejectAbort(active.reason)
    }
    active.addEventListener('abort', onAbort, { once: true })
    const run = async (): Promise<T> => {
      const pool = await this.getPool()
      active.throwIfAborted()
      const connection = await pool.getConnection()
      let drop = false
      try {
        active.throwIfAborted()
        current = connection
        // Writes can alter pooled session state even after a rollback.
        drop = writing
        return await work(connection, active)
      } catch (error) {
        drop = true
        throw error
      } finally {
        current = undefined
        // A late result must never give the connection back to another caller
        // before the interrupted work and break request have both settled.
        await interrupt
        await connection.close({ drop: drop || active.aborted }).catch(() => {})
      }
    }
    try {
      return await Promise.race([run(), aborted])
    } catch (error) {
      active.throwIfAborted()
      throw safeError(error)
    } finally {
      clearTimeout(timer)
      active.removeEventListener('abort', onAbort)
    }
  }

  private executeOptions(extra?: Record<string, unknown>): Record<string, unknown> {
    const driver = this.driver!
    // Per-execution conversions preserve NUMBER precision without changing
    // global driver settings shared by other DSH plugins.
    const fetchTypeHandler = ({ dbType }: { dbType: object }) => {
      if (dbType === driver.NUMBER || dbType === driver.CLOB || dbType === driver.NCLOB) return { type: driver.STRING }
      if (dbType === driver.BLOB) return { type: driver.BUFFER }
    }
    return { outFormat: driver.OUT_FORMAT_ARRAY, autoCommit: false, fetchTypeHandler, ...extra }
  }
  /** Internal helper: run one statement, return raw result. Accepts string or {sql, values}. */
  private async runSingle(sqlOrObj: string | { sql: string; values?: unknown[] }, signal?: AbortSignal): Promise<OracleResult> {
    const sql = typeof sqlOrObj === 'string' ? sqlOrObj : sqlOrObj.sql
    const values = typeof sqlOrObj === 'string' ? [] : (sqlOrObj.values ?? [])
    return await this.withSignalConnection(signal, async (connection) => await connection.execute(sql, values, this.executeOptions()))
  }
  async listTables(signal?: AbortSignal, schema?: string): Promise<string[]> {
    const owner = typeof schema === 'string' && schema.trim() !== '' ? schema.trim().toUpperCase() : undefined
    const params: string[] = []
    let sql = `SELECT owner, table_name FROM all_tables
                 WHERE owner NOT IN (${SYSTEM_SCHEMAS.map((_, i) => ':' + (i + 1)).join(', ')})`
    params.push(...SYSTEM_SCHEMAS)
    if (owner !== undefined) {
      sql += ' AND owner = :' + (params.length + 1)
      params.push(owner)
    }
    sql += ' ORDER BY owner, table_name'
    const result = await this.runSingle({ sql, values: params }, signal)
    const rows = result.rows ?? []
    const currentUser = (this.connection.user ?? '').toUpperCase()
    return rows.map(([ownerName, tableName]) => ownerName === currentUser
      ? String(tableName)
      : `${String(ownerName)}.${String(tableName)}`)
  }
  async describeTable(table: string, signal?: AbortSignal): Promise<ColumnInfo[]> {
    const ref = parseTableRef(table, '表名')
    const owner = (ref.schema ?? this.connection.user ?? '').toUpperCase()
    const tableName = ref.table.toUpperCase()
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
    }, signal)
    const pk = await this.runSingle({
      sql: `SELECT cols.COLUMN_NAME
              FROM all_constraints cons
              JOIN all_cons_columns cols
                ON cols.OWNER = cons.OWNER AND cols.CONSTRAINT_NAME = cons.CONSTRAINT_NAME
             WHERE cons.OWNER = :1 AND cons.TABLE_NAME = :2 AND cons.CONSTRAINT_TYPE = 'P'`,
      values: [owner, tableName],
    }, signal)
    const pkColumns = new Set((pk.rows ?? []).map((row) => String(row[0])))
    const rows = result.rows ?? []
    if (rows.length === 0) {
      // Table may exist but with different case / belong to another schema — surface empty.
      return []
    }
    return rows.map(([name, dataType, fullType, nullable, dataDefault, comment]) => ({
      name: String(name),
      type: String(fullType ?? dataType ?? ''),
      notNull: String(nullable ?? 'Y').toUpperCase() === 'N',
      primaryKey: pkColumns.has(String(name)),
      defaultValue: dataDefault === null || dataDefault === undefined ? null : String(dataDefault).trim(),
      comment: typeof comment === 'string' && comment !== '' ? comment : null,
    }))
  }
  async describeTableDetail(table: string, signal?: AbortSignal): Promise<TableSchemaDetail> {
    const ref = parseTableRef(table, '表名')
    const owner = (ref.schema ?? this.connection.user ?? '').toUpperCase()
    const tableName = ref.table.toUpperCase()
    const columns = await this.describeTable(table, signal)
    if (columns.length === 0) {
      return {
        table: ref.table,
        ...(ref.schema !== undefined ? { schema: ref.schema } : {}),
        comment: null,
        columns: [],
        indexes: [],
        foreignKeys: [],
      }
    }
    const [indexResult, fkResult, commentResult] = await Promise.all([
      this.runSingle({
        sql: `SELECT ix.INDEX_NAME, ix.UNIQUENESS, ic.COLUMN_NAME, ic.COLUMN_POSITION
                FROM all_indexes ix
                JOIN all_ind_columns ic
                  ON ic.INDEX_OWNER = ix.OWNER AND ic.INDEX_NAME = ix.INDEX_NAME
               WHERE ix.TABLE_OWNER = :1 AND ix.TABLE_NAME = :2
               ORDER BY ix.INDEX_NAME, ic.COLUMN_POSITION`,
        values: [owner, tableName],
      }, signal),
      this.runSingle({
        sql: `SELECT cc.COLUMN_NAME, r.TABLE_NAME, rc.COLUMN_NAME
                FROM all_constraints cons
                JOIN all_cons_columns cc
                  ON cc.OWNER = cons.OWNER AND cc.CONSTRAINT_NAME = cons.CONSTRAINT_NAME
                JOIN all_constraints r
                  ON r.OWNER = cons.R_OWNER AND r.CONSTRAINT_NAME = cons.R_CONSTRAINT_NAME
                JOIN all_cons_columns rc
                  ON rc.OWNER = r.OWNER AND rc.CONSTRAINT_NAME = r.CONSTRAINT_NAME AND rc.POSITION = cc.POSITION
               WHERE cons.OWNER = :1 AND cons.TABLE_NAME = :2 AND cons.CONSTRAINT_TYPE = 'R'
               ORDER BY cc.CONSTRAINT_NAME, cc.POSITION`,
        values: [owner, tableName],
      }, signal),
      this.runSingle({
        sql: 'SELECT COMMENTS FROM all_tab_comments WHERE OWNER = :1 AND TABLE_NAME = :2',
        values: [owner, tableName],
      }, signal),
    ])
    const indexMap = new Map<string, { unique: boolean; cols: Array<{ seq: number; col: string }> }>()
    for (const [name, uniqueness, colName, position] of indexResult.rows ?? []) {
      const keyName = String(name ?? '')
      if (keyName === '') continue
      const entry = indexMap.get(keyName) ?? { unique: String(uniqueness ?? '').toUpperCase() === 'UNIQUE', cols: [] }
      entry.cols.push({ seq: Number(position ?? 0), col: String(colName ?? '<expr>') })
      indexMap.set(keyName, entry)
    }
    const indexes: IndexInfo[] = [...indexMap.entries()].map(([name, info]) => ({
      name,
      unique: info.unique,
      columns: info.cols.sort((a, b) => a.seq - b.seq).map((item) => item.col),
    }))
    const foreignKeys: ForeignKeyInfo[] = (fkResult.rows ?? []).map(([column, refTable, refColumn]) => ({
      column: String(column ?? ''),
      refTable: String(refTable ?? ''),
      refColumn: String(refColumn ?? ''),
    }))
    const rawComment = commentResult.rows?.[0]?.[0]
    const comment = typeof rawComment === 'string' && rawComment !== '' ? rawComment : null
    return {
      table: ref.table,
      ...(ref.schema !== undefined ? { schema: ref.schema } : {}),
      comment,
      columns,
      indexes,
      foreignKeys,
    }
  }
  async query(sql: string, limit?: number, signal?: AbortSignal, options?: QueryOptions): Promise<QueryResult> {
    const statement = assertReadQuery(sql, 'oracle')
    return this.withSignalConnection(signal, async (connection, active) => {
      await connection.execute('SET TRANSACTION READ ONLY', [], { autoCommit: false })
      try {
        active.throwIfAborted()
        const maxRows = limit !== undefined && limit > 0 ? limit : 100000
        const result = await connection.execute(statement, options?.params ?? [], this.executeOptions({ maxRows }))
        const columns = (result.metaData ?? []).map(meta => String(meta.name))
        return { columns, rows: (result.rows ?? []).map(row => row.map(toJs)) }
      } finally {
        await connection.rollback()
      }
    }, options?.timeoutMs)
  }

  async exec(sql: string, signal?: AbortSignal, options?: ExecOptions): Promise<number> {
    if (this.readOnly || this.connection.readOnly) throw new Error('当前配置 readOnly=true，禁止写入数据库。')
    signal?.throwIfAborted()
    const stmts = splitSqlStatements(sql, 'oracle')
    if (stmts.length === 0) return 0
    const params = options?.params ?? []
    if (params.length && stmts.length > 1) throw new Error('带参数（params）的 sql_exec 仅支持单条语句。')
    return this.withSignalConnection(signal, async (connection, active) => {
      let total = 0
      try {
        for (const stmt of stmts) {
          active.throwIfAborted()
          const result = await connection.execute(stmt, params, this.executeOptions())
          total += Number(result.rowsAffected ?? 0)
        }
        active.throwIfAborted()
        await connection.commit()
        return total
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw error
      }
    }, options?.timeoutMs, true)
  }
  async ping(signal?: AbortSignal): Promise<void> {
    await this.runSingle('SELECT 1 FROM DUAL', signal)
  }
  async close(): Promise<void> {
    const pending = this.poolPromise
    this.poolPromise = undefined
    const pool = await pending?.catch(() => undefined)
    if (pool) await pool.close(0).catch(error => { throw safeError(error) })
  }
}
