import test from 'node:test'
import manifest from '../package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import { buildSqlTools, createAdapter, resolveConfig } from '../lib/index.js'
import { OracleAdapter, oracleConnectString } from '../lib/oracle-adapter.js'
import { assertReadQuery, splitSqlStatements } from '../lib/sql-lexer.js'

const config = { name: 'ora', engine: 'oracle', host: 'db.example.test', user: 'reader', database: 'service' }
const resolve = (overrides, env = {}) => resolveConfig({ connections: [{ ...config, ...overrides }] }, env).connections[0]

test('default DSH installs never pull in the Oracle driver install script', () => {
  assert.equal(manifest.dependencies?.oracledb, undefined)
  assert.equal(manifest.optionalDependencies?.oracledb, undefined)
  assert.equal(manifest.peerDependencies.oracledb, '^6.9.0')
  assert.equal(manifest.peerDependenciesMeta.oracledb.optional, true)
})

function fixture(overrides = {}) {
  const calls = []
  const conn = {
    async execute(sql, binds, options) { calls.push({ sql, binds, options }); return {} },
    async break() { calls.push('break') },
    async rollback() { calls.push('rollback') },
    async commit() { calls.push('commit') },
    async close({ drop }) { calls.push(drop ? 'drop' : 'release') },
    ...overrides,
  }
  const pool = { async getConnection() { return conn }, async close() { calls.push('pool.close') } }
  const driver = {
    thin: true, OUT_FORMAT_ARRAY: 4001,
    CLOB: {}, NCLOB: {}, BLOB: {}, NUMBER: {}, STRING: {}, BUFFER: {},
    fetchAsString: Object.freeze([]), fetchAsBuffer: Object.freeze([]),
    async createPool(options) { calls.push(options); return pool },
  }
  const adapter = new OracleAdapter(config, false, async () => driver)
  return { adapter, calls, conn, pool, driver }
}

test('Oracle URL parses secrets separately, defaults to 1521, supports TCPS and IPv6', () => {
  const row = resolveConfig({ connections: [{
    name: 'ora', engine: 'oracle', url: 'oracle://reader:p%40ss@[2001:db8::1]/sample.local?sslmode=verify-full',
  }] }, {}).connections[0]
  assert.equal(row.password, 'p@ss')
  assert.equal(row.port, 1521)
  assert.equal(oracleConnectString(row), 'tcps://[2001:db8::1]:1521/sample.local?ssl_server_dn_match=yes')
  assert.equal(resolve({}, { DSH_SQL_PASSWORD_ORA: 'fixture' }).password, 'fixture')
  assert.equal(oracleConnectString(resolve({})), 'db.example.test:1521/service')
  assert.equal(createAdapter(config).engine, 'oracle')
})

test('Oracle rejects unsupported TLS settings and raw descriptor options before connecting', () => {
  for (const ssl of ['allow', 'prefer', { rejectUnauthorized: false }, { ca: 'pem' }]) {
    assert.throws(() => resolve({ ssl }), /SSL/)
  }
  for (const ssl of [true, 'require', 'verify-ca', 'verify-full']) {
    assert.match(oracleConnectString(resolve({ ssl })), /^tcps:\/\//)
  }
  for (const overrides of [
    { database: 'service?x=foo' }, { host: 'db.example,other.example' }, { port: 70000 },
    { url: 'oracle://db.example/service?wallet_location=ignored' },
    { url: 'oracle://db.example/service?ssl=' },
    { url: 'oracle://db.example/service?sslmode=verify-full', ssl: false },
    { url: 'oracle://db.example/service?ssl=true&sslmode=disable' },
  ]) assert.throws(() => resolve(overrides), /Oracle/)
})

test('Oracle query enforces read-only transaction, row cap, binds and per-call conversion', async () => {
  const { adapter, calls, conn, driver } = fixture()
  const execute = conn.execute
  conn.execute = async (...args) => {
    await execute(...args)
    return { metaData: [{ name: 'NUM' }, { name: 'DATA' }], rows: [['9007199254740993', Buffer.from([255])]] }
  }
  const result = await adapter.query('SELECT :1, data FROM sample;', 21, undefined, { params: [7], timeoutMs: 30 })
  assert.deepEqual(result.rows, [['9007199254740993', '0xff']])
  assert.equal(calls[0].poolMin, 0)
  assert.equal(calls[1].sql, 'SET TRANSACTION READ ONLY')
  assert.equal(calls[1].options.autoCommit, false)
  assert.equal(calls[2].sql, 'SELECT :1, data FROM sample')
  assert.deepEqual(calls[2].binds, [7])
  assert.equal(calls[2].options.maxRows, 21)
  for (const dbType of [driver.CLOB, driver.NCLOB, driver.NUMBER]) {
    assert.equal(calls[2].options.fetchTypeHandler({ dbType }).type, driver.STRING)
  }
  assert.equal(calls[2].options.fetchTypeHandler({ dbType: driver.BLOB }).type, driver.BUFFER)
  await delay(50)
  assert.deepEqual(calls.slice(3), ['rollback', 'release'])
  await adapter.close()
  assert.equal(calls.at(-1), 'pool.close')
})

test('Oracle read gate rejects writes, sequence advancement, EXPLAIN PLAN and multiple statements', async () => {
  const { adapter, calls } = fixture()
  for (const sql of ['DELETE FROM sample', 'SELECT seq.NEXTVAL FROM dual', 'EXPLAIN PLAN FOR SELECT 1 FROM dual', 'SELECT 1 FROM dual; DELETE FROM t']) {
    await assert.rejects(adapter.query(sql))
  }
  assert.equal(calls.length, 0)
  const quoted = "SELECT q'[it\u0027s; literal]' FROM dual"
  assert.equal(assertReadQuery(quoted, 'oracle'), quoted)
  assert.deepEqual(splitSqlStatements(quoted + '; SELECT 2 FROM dual', 'oracle'), [quoted, 'SELECT 2 FROM dual'])
})

test('Oracle rejects thick mode and masks driver messages without losing error codes', async () => {
  const { adapter, driver, calls } = fixture()
  driver.thin = false
  await assert.rejects(adapter.ping(), /Thin/)
  assert.equal(calls.length, 0)
  driver.thin = true
  driver.createPool = async () => { throw new Error('ORA-01017: oracle://reader:fixture-secret@db.example') }
  await assert.rejects(adapter.ping(), e => /ORA-01017/.test(e.message) && !/fixture-secret|reader/.test(e.message))
})

test('Oracle rollback failure discards the connection and cannot report success', async () => {
  const { adapter, calls } = fixture({ async rollback() { throw new Error('ORA-03113') } })
  await assert.rejects(adapter.query('SELECT 1 FROM dual'), /ORA-03113/)
  assert.equal(calls.at(-1), 'drop')
})

test('Oracle cancellation during acquisition releases late connections without running SQL', async () => {
  const { adapter, calls, pool, conn } = fixture()
  const waiting = Promise.withResolvers()
  pool.getConnection = () => waiting.promise
  const controller = new AbortController()
  const result = adapter.ping(controller.signal)
  await flush()
  controller.abort(new Error('cancelled'))
  await assert.rejects(result, /cancelled/)
  waiting.resolve(conn)
  await flush()
  assert.deepEqual(calls.slice(1), ['drop'])
})

test('Oracle abort or timeout interrupts before rollback and cannot commit late writes', async () => {
  for (const stop of ['abort', 'timeout']) {
    const waiting = Promise.withResolvers()
    const { adapter, calls } = fixture({ execute: () => waiting.promise })
    const ctrl = new AbortController()
    const result = adapter.exec('UPDATE t SET a=:1', ctrl.signal, { params: [1], timeoutMs: stop === 'timeout' ? 30 : 5000 })
    if (stop === 'abort') { await flush(); ctrl.abort(new Error('cancelled')) }
    await assert.rejects(result, /cancelled|timed out/)
    assert.deepEqual(calls.slice(1), ['break'])
    waiting.resolve({ rowsAffected: 1 })
    await flush()
    assert.deepEqual(calls.slice(1), ['break', 'rollback', 'drop'])
  }
})

test('Oracle exec enforces read-only and single-statement binds and commits successful DML once', async () => {
  const { adapter, calls, conn } = fixture()
  await assert.rejects(createAdapter(config, { readOnly: true }).exec('DELETE FROM a'), /readOnly/)
  await assert.rejects(adapter.exec('DELETE FROM a; DELETE FROM b', undefined, { params: [1] }), /params/)
  const execute = conn.execute
  conn.execute = async (...args) => { await execute(...args); return { rowsAffected: 2 } }
  assert.equal(await adapter.exec('UPDATE t SET a=:1', undefined, { params: [5] }), 2)
  assert.deepEqual(calls[1].binds, [5])
  assert.deepEqual(calls.slice(2), ['commit', 'drop'])
})

test('Oracle statistics use user_tables only and preserve unknown row counts', async () => {
  const { tools, adapters } = buildSqlTools(resolveConfig({ connections: [config] }, {}), () => 'ask')
  const queries = []
  adapters.set('ora', { engine: 'oracle', async query(sql) {
    queries.push(sql)
    return { rows: [['EMP', '42'], ['ORDERS', null]] }
  } })
  const stats = await tools.find(t => t.name === 'sql_stats').execute({})
  assert.equal(queries.length, 1)
  assert.match(queries[0], /FROM user_tables/)
  assert.deepEqual(stats.tables, [{ name: 'EMP', estimated: true, rowCount: 42 }, { name: 'ORDERS' }])
  assert.equal(stats.sizeBytes, -1)
})

test('Oracle schema binds the owner, orders indexes and pairs composite foreign keys by position', async () => {
  const { adapter, calls, conn } = fixture()
  const queries = []
  conn.execute = async (sql, binds) => {
    queries.push({ sql, binds })
    if (sql.includes('all_tab_columns')) return { rows: [['ID', 'NUMBER', 'NUMBER(10,0)', 'N', null, 'identifier']] }
    if (sql.includes('all_indexes')) return { rows: [['IX', 'UNIQUE', 'B', '2'], ['IX', 'UNIQUE', 'A', '1']] }
    if (sql.includes('rc.POSITION = cc.POSITION')) return { rows: [['A', 'PARENT', 'X'], ['B', 'PARENT', 'Y']] }
    if (sql.includes('all_tab_comments')) return { rows: [['sample table']] }
    return { rows: [['ID']] }
  }
  const detail = await adapter.describeTableDetail('hr.sample')
  assert.equal(queries.length, 5)
  for (const { binds } of queries) assert.deepEqual(binds, ['HR', 'SAMPLE'])
  assert.ok(queries.some(({ sql }) => sql.includes('ix.TABLE_OWNER = :1')))
  assert.equal(detail.comment, 'sample table')
  assert.equal(detail.columns[0].primaryKey, true)
  assert.deepEqual(detail.indexes, [{ name: 'IX', unique: true, columns: ['A', 'B'] }])
  assert.deepEqual(detail.foreignKeys, [
    { column: 'A', refTable: 'PARENT', refColumn: 'X' },
    { column: 'B', refTable: 'PARENT', refColumn: 'Y' },
  ])
  assert.equal(calls.filter(c => c === 'release').length, 5)
})
