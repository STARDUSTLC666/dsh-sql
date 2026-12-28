**简体中文** · [English](README.en.md)

# SQL

> **先看表结构，再把查询结果整理成可分享的表格。**

在 DeepSeek Harness 中连接 SQLite、MySQL、PostgreSQL 或 Oracle。可启用只读模式，指定需要脱敏的列，再将结果导出为 CSV 或 Markdown。高风险操作需核对 SQL 和参数后审批。需要 DSH `>=0.2.2-rc.3`。

[![npm](https://img.shields.io/npm/v/dsh-sql)](https://www.npmjs.com/package/dsh-sql) [![downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-sql-downloads.svg)](https://www.npmjs.com/package/dsh-sql) [![total downloads](https://raw.githubusercontent.com/STARDUSTLC666/dsh-suite/npm-downloads/assets/dsh-sql-total-downloads.svg)](https://www.npmjs.com/package/dsh-sql)

**[核心能力](#核心能力) · [安装](#安装) · [最快 3 步用起来](#最快-3-步用起来) · [完整说明](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/USAGE.md)**

<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-zh-mobile-dark.svg">
  <source media="(max-width: 640px)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-zh-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-zh-dark.svg">
  <img src="https://raw.githubusercontent.com/STARDUSTLC666/dsh-sql/master/docs/assets/intro/workflow-zh-light.svg" alt="先看表结构，再用查询回答问题。 · 流程示意" width="100%">
</picture>

## 核心能力

| 模块 | 核心特性 |
| :--- | :--- |
| **多引擎与云库 SSL** | 统一管理 SQLite / MySQL / PostgreSQL / Oracle，支持直接粘贴 `url` 连接串与各引擎支持的 TLS/SSL 配置；密码自动脱敏并支持环境变量 `DSH_SQL_PASSWORD_<连接名大写>` |
| **批量结构探查** | 按 `schema`/`pattern` 列出表与 PG 物化视图；支持单表或最多 20 张表并发查看字段、默认值、PG 枚举值、注释、索引与外键 |
| **引擎级只读查询** | `sql_query` 强制走 SQLite `PRAGMA query_only` 与 MySQL/PG/Oracle 只读事务（含 PG 游标复用与服务端超时），支持行数上限、`params` 参数化及 Markdown/CSV/JSON 输出 |
| **敏感列脱敏与锁死写入** | 支持全局或单连接 `readOnly` 锁死写入，以及热生效的 `redactColumns` 敏感列自动打码（`[REDACTED]`） |
| **高危 SQL 审批门** | `sql_exec` 支持参数化与多语句脚本；审批卡完整列出目标连接、绑定参数、每条 SQL 与 `⚠️ 高危提示`（`DROP`/`TRUNCATE`/无 `WHERE` 删改） |

## 安装

在 DSH 桌面版「插件」面板安装 `dsh-sql`，或使用命令行：

```bash
dsh plugin --profile desktop add dsh-sql
```

网页版将 `desktop` 改为 `web`，安装后重启 DSH。宿主要求：`>=0.2.2-rc.3`。

<a id="开始使用"></a>
## 最快 3 步用起来

1. **添加并测试连接（保存即生效）**：打开 **DSH 设置 → 数据库**（也可在 **设置 → 内置插件 → 数据库** 或 **插件 → 数据库** 中打开），可视化添加连接或粘贴 `url`、点击 **测试连接 / 测试草稿连接** 一键校验连通性；生产库可勾选全局或单连接 `readOnly` 锁死写入，并按需配置 `redactColumns` 敏感列脱敏。
2. **先探查结构与规模**：让助手先跑连通性自检，列出表清单、字段定义与外键关系，再写业务查询，避免盲猜表名或扫崩大表。
3. **只读分析，写入逐条审批**：日常查询自动受只读事务与行数上限保护；修改数据时在审批卡核对每条 SQL 与参数，确认后再执行并复查。

### 常用对话示例

- **陌生库盘点**：`先检查数据库连接状态，列出当前库里的所有表和大概行数，帮我梳理核心业务表关系。`
- **只读分析导 CSV**：`先看 orders 和 users 的字段结构，再用只读查询统计最近 7 天各状态订单量与总金额，结果给我一份 CSV。`
- **审慎改数闭环**：`先查 id = 42 这笔订单当前状态，再生成改为 paid 的更新语句让我审批，执行完后再查一次确认。`

### Oracle 连接说明

选择 **Oracle**，将数据库字段填写为 `SERVICE_NAME`，默认端口为 1521。设置页面支持简体中文、英文和俄文。

只有使用 Oracle 时才需要在运行插件的 DSH profile 中另装 `oracledb`。驱动使用 Thin 模式，无需 Instant Client。停止该 profile 后，在它的目录中运行 `pnpm add oracledb@6.10.0 --ignore-scripts`，然后重新启动。使用 pnpm 11 时，可在该 profile 的 `pnpm-workspace.yaml` 中将 `allowBuilds` 下的 `oracledb` 设为 `false`，避免后续安装再次询问。保留已有的其他配置。

例如，为名为 `reports` 的连接填写 `oracle://reader@db.example.test:1521/service?sslmode=verify-full`，通过 `DSH_SQL_PASSWORD_REPORTS` 提供密码。请按实际 TCPS 监听端口调整连接串。SSL 留空或禁用时使用普通 TCP。`true`、`require`、`verify-ca` 和 `verify-full` 均使用 TCPS 并校验证书与服务器身份。仅支持单主机和服务名，不接受钱包、原始连接描述符或自定义 CA 配置。

用 `SELECT :1 FROM dual` 和 `params: [1]` 测试参数绑定。`sql_query` 使用只读事务。请使用最小权限账号并限制函数执行权限。Oracle DDL 可能隐式提交，取消操作无法撤销已提交的变更。多语句脚本按 SQL 语句拆分，不支持 PL/SQL 块。`sql_stats` 使用当前用户的 `USER_TABLES.NUM_ROWS` 估算行数，数据库大小未知时返回 `-1`。

## 常见卡点自检

| 现象 | 原因 | 处理方式 |
| :--- | :--- | :--- |
| 只看到 `default (:memory:)` 且无业务表 | 尚未配置外部连接，当前使用临时内存库 | 打开 **DSH 设置 → 数据库**（或「设置 → 内置插件 → 数据库」/「插件 → 数据库」）添加连接、一键测试并保存（保存即生效，无需重启） |
| `ECONNREFUSED` / `ETIMEDOUT` | 数据库未启动、地址端口错误或防火墙拦截 | 核对服务状态与端口配置后点击「测试连接」或重新自检 |
| TLS/SSL 握手或证书校验失败 | 云库要求加密或自签名证书未信任 | 配置 `ssl` / `?sslmode=`（自签名可用 `{ rejectUnauthorized: false }` 或指定 `ca`） |
| `Access denied` / 认证失败 | 用户名或密码有误 | 在 **设置 → 数据库** 重填密码并点击「测试连接」验证，或设置环境变量 `DSH_SQL_PASSWORD_<连接名大写>` |
| 写操作提示策略 `never` 无法询问 | 会话处于不弹窗模式，安全拒绝静默写入 | 切回可询问（`ask`）模式；纯只读场景开启 `readOnly` 即可 |

## 插件更新

在原生插件详情页底部检查更新。默认自动检查，**默认不自动安装**；Suite 管理的组件随整包更新。

## 文档与反馈

- [使用说明与配置参考](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/USAGE.md) · [详细参考](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/REFERENCE.zh.md) · [更新记录](https://github.com/STARDUSTLC666/dsh-sql/blob/master/CHANGELOG.md) · [验证历史](https://github.com/STARDUSTLC666/dsh-sql/blob/master/docs/VALIDATION.md)
- 欢迎 Star、提交 [Issues](https://github.com/STARDUSTLC666/dsh-sql/issues) 与 [PR](https://github.com/STARDUSTLC666/dsh-sql/pulls)（反馈请移除凭据）。

## License

[MIT](https://github.com/STARDUSTLC666/dsh-sql/blob/master/LICENSE)

<a id="依赖与配置"></a>
