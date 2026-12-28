[简体中文](README.md) · **English**

# SQL

> **Inspect the schema before turning query results into a table you can share.**

Connect SQLite, MySQL, PostgreSQL or Oracle to DeepSeek Harness. Use read-only mode, choose columns to mask and export query results as CSV or Markdown. High-risk operations require approval of the SQL and its parameters. Requires DSH `>=0.2.2-rc.3`.

[![npm](https://img.shields.io/npm/v/dsh-sql)](https://www.npmjs.com/package/dsh-sql) [![downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-sql-downloads.svg)](https://www.npmjs.com/package/dsh-sql) [![total downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-sql-total-downloads.svg)](https://www.npmjs.com/package/dsh-sql)

**[Features](#features) · [Install](#install) · [Get Started in 3 Steps](#get-started-in-3-steps) · [Full Guide](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/USAGE.en.md)**

<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-en-mobile-dark.svg">
  <source media="(max-width: 640px)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-en-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-en-dark.svg">
  <img src="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-en-light.svg" alt="Inspect the schema, then answer questions with data. · workflow illustration" width="100%">
</picture>

## Features

| Pillar | Capabilities |
| :--- | :--- |
| **Multi-Engine & Cloud TLS** | Manage SQLite, MySQL, PostgreSQL and Oracle via form fields or `url` URIs with engine-specific TLS options. Passwords stay masked or load from `DSH_SQL_PASSWORD_<NAME>` |
| **Batch Schema Discovery** | List tables and PG materialized views by `schema`/`pattern`; inspect up to 20 tables concurrently for columns, defaults, PG `enumValues`, comments, indexes & foreign keys |
| **Engine-Level Read-Only** | `sql_query` enforces SQLite `PRAGMA query_only` and MySQL/PG/Oracle `READ ONLY` transactions (with PG cursor reuse & server timeouts), emitting GFM Markdown, CSV, or JSON |
| **Redaction & Write Locks** | Lock writes globally or per connection via `readOnly`, and mask sensitive fields live via `redactColumns` (`[REDACTED]`) |
| **Approval-Gated Writes** | `sql_exec` supports parameterized multi-statement scripts while showing target DB, bound `params`, SQL text, and `⚠️` risk warnings (`DROP`/`TRUNCATE`/unfiltered writes) before execution |

## Install

Open **Plugins** in the DSH desktop app and install `dsh-sql`, or use the CLI:

```bash
dsh plugin --profile desktop add dsh-sql
```

For the web profile, replace `desktop` with `web` and restart DSH. Requires DSH `>=0.2.2-rc.3`.

<a id="start-using-it"></a>
## Get Started in 3 Steps

1. **Add and test connections (applies live)**: Open **DSH Settings → SQL Databases** (also accessible via **Settings → Built-in Plugins → SQL** or **Plugins → SQL (`dsh-sql`)**), paste a `url` or fill host credentials, run one-click **Test / Test draft** connectivity checks, and toggle `readOnly` or `redactColumns` as needed.
2. **Explore schema first**: Run a health check and inspect table lists, columns, and foreign keys before querying live tables.
3. **Query safely, approve writes**: Read queries stay strictly bounded and read-only; writes display every statement and bound parameter in an approval card before running.

### Copy-Ready Prompts

- **Schema overview**: `Check my database connection health, list all tables with approximate row counts, and summarize how the core tables relate.`
- **Read-only CSV analytics**: `Inspect the orders and users columns first, then run a read-only query for order counts and revenue over the past 7 days by status as CSV.`
- **Careful update loop**: `Query order id = 42 first so I can verify the row, then run the update to mark it paid with confirmation, and re-query afterward.`

### Connecting to Oracle

Select **Oracle** and enter a `SERVICE_NAME` in the database field. The default port is 1521. The settings UI supports English, Simplified Chinese and Russian.

Only Oracle users need the optional `oracledb` peer. Thin mode requires no Instant Client. Stop the DSH profile, run `pnpm add oracledb@6.10.0 --ignore-scripts` in that profile directory, then restart it. For pnpm 11, set `oracledb` to `false` under `allowBuilds` in the profile’s `pnpm-workspace.yaml` to keep later installs from prompting about its native installer. Preserve the other entries.

For a connection named `reports`, use `oracle://reader@db.example.test:1521/service?sslmode=verify-full` and supply the password through `DSH_SQL_PASSWORD_REPORTS`. Adjust the port to match your TCPS listener. Unset or disabled SSL uses plain TCP. The `true`, `require`, `verify-ca` and `verify-full` settings all use TCPS with certificate and server identity checks. Use a single host and service name. Wallets, raw descriptors and custom CA settings are unsupported.

Try `SELECT :1 FROM dual` with `params: [1]`. The `sql_query` tool starts a read-only transaction. Use a least-privilege account with restricted function execution rights. Oracle DDL can commit implicitly. Cancellation cannot undo committed changes. The script splitter handles SQL statements only and does not support PL/SQL blocks. The `sql_stats` tool uses the current user's `USER_TABLES.NUM_ROWS` estimates and returns `-1` for unknown database size.

## Quick Troubleshooting Checklist

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| Only `default (:memory:)` appears | No external database configured yet | Open **DSH Settings → SQL Databases** (or **Settings → Built-in Plugins → SQL** / **Plugins → SQL**), add & test your connection, and save (applies live) |
| `ECONNREFUSED` / `ETIMEDOUT` | DB server down, wrong host/port, or firewall | Verify host, port, and server status in **Settings → SQL Databases**, click **Test**, or re-run health check |
| TLS/SSL certificate error | Cloud DB requires TLS or self-signed cert rejected | Configure `ssl` / `?sslmode=` (or `{ rejectUnauthorized: false }` / `ca` path) |
| `Access denied` / auth failed | Incorrect credentials | Update password in **Settings → SQL Databases** (verify with **Test**) or set `DSH_SQL_PASSWORD_<CONNECTION_UPPER>` |
| Write blocked under `never` policy | Session blocks interactive approval cards | Switch to interactive (`ask`) mode, or enable `readOnly` for read-only workflows |

## Plugin updates

Check updates at the bottom of native plugin details. Automatic checks are on by default; **automatic installation is off**. Suite-managed components update with their bundle.

## Documentation & feedback

- [Usage guide](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/USAGE.en.md) · [Full reference](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/REFERENCE.en.md) · [Release notes](https://github.com/STARDUSTLC666/dsh-sql/blob/master/CHANGELOG.md) · [Validation history](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/VALIDATION.md)
- Stars, [Issues](https://github.com/STARDUSTLC666/dsh-sql/issues), and [PRs](https://github.com/STARDUSTLC666/dsh-sql/pulls) are welcome (strip credentials first).

## License

[MIT](https://github.com/STARDUSTLC666/dsh-sql/blob/master/LICENSE)

<a id="what-it-does"></a>
<a id="requirements-and-configuration"></a>
