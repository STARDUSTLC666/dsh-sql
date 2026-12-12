import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdapter } from '../lib/index.js'

test('SQLite lists sqliteX user tables but still omits sqlite_sequence and sqlite_stat1', async t => {
  const db = createAdapter({ name: 'catalog', engine: 'sqlite', file: ':memory:' })
  t.after(() => db.close())
  await db.exec('CREATE TABLE SQLiteCache (id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE sqlite2 (v TEXT); ANALYZE')
  for (const schema of [undefined, 'main']) {
    assert.deepEqual(await db.listTables(undefined, schema), ['SQLiteCache', 'sqlite2'])
  }
})

test('SQLite schema includes both virtual and stored generated columns returned by SELECT *', async t => {
  const db = createAdapter({ name: 'computed', engine: 'sqlite', file: ':memory:' })
  t.after(() => db.close())
  await db.exec('CREATE TABLE prices (net INTEGER, gross INTEGER AS (net + 1) STORED, cents INTEGER AS (net * 100) VIRTUAL)')
  const selected = await db.query('SELECT * FROM prices')
  assert.deepEqual(selected.columns, ['net', 'gross', 'cents'])
  assert.deepEqual((await db.describeTable('prices')).map(c => c.name), selected.columns)
  assert.deepEqual((await db.describeTableDetail('main.prices')).columns.map(c => c.name), selected.columns)
})
