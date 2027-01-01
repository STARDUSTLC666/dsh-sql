/**
 * SQL 词法去噪、语句切分、只读断言与写脚本摘要。
 *
 * 按 SQLite / MySQL / PostgreSQL 三种引擎的真实词法规则扫描注释、字符串、
 * 引号标识符与分号分隔符，避免注释拼接绕过或引号转义错位隐藏后续语句。
 *
 * @module dsh-sql/sql-lexer
 */
const STRIPPED_ONLY = { stripped: true, statements: false };
const STATEMENTS_ONLY = { stripped: false, statements: true };
const ORACLE_Q_PAIRS = { '[': ']', '(': ')', '{': '}', '<': '>' };
/** 只读语句关键字白名单。 */
const READ_KEYWORDS = /^(select|pragma|explain|show|describe|desc|with)\b/i;
/** 允许外层带括号的只读查询关键字（如 `(SELECT 1) UNION (SELECT 2)`）。 */
const PAREN_READ_KEYWORDS = /^(select|with)\b/i;
/** 允许走游标/子查询分页的结果集查询起始关键字。 */
const CURSOR_ELIGIBLE_KEYWORDS = /^(select|with|values|table)\b/i;
/**
 * 写操作关键字：出在 SELECT/EXPLAIN/WITH 语句里即拒绝。
 *
 * `replace(?!\s*\()` 放行字符串函数 `REPLACE(a, b, c)`，
 * 仍拦截 `REPLACE INTO ...` / `REPLACE tbl SET ...` 等写语句。
 */
const WRITE_KEYWORDS = /\b(?:insert|update|delete|replace(?!\s*\()|merge|drop|alter|create|truncate|call|execute|copy|grant|revoke|attach|detach|vacuum|reindex|refresh|set|reset|begin|commit|rollback|savepoint|release|analyze|load_extension)\b/i;
/** 行锁查询子句：只读查询与游标查询均拒绝。 */
const ROW_LOCK_CLAUSES = /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b|\block\s+in\s+share\s+mode\b/i;
/** `WITH` CTE 之后可能出现的主语句动词。 */
const MAIN_AFTER_WITH_VERBS = new Set([
    'select',
    'insert',
    'update',
    'delete',
    'merge',
    'replace',
    'values',
    'table',
]);
/** 审批摘要中最多直接展开的高危提示条数。 */
const MAX_WRITE_RISK_DISPLAY = 20;
/** PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, ...)` 选项列表语法。 */
const EXPLAIN_OPTION_LIST = /^(explain\s*\()(\s*[a-z_]+(?:\s+(?:on|off|true|false|text|xml|json|yaml|none|binary|1|0))?(?:\s*,\s*[a-z_]+(?:\s+(?:on|off|true|false|text|xml|json|yaml|none|binary|1|0))?)*\s*)(\))(?=\s*\S)/i;
/** 允许不带参数的只读 PRAGMA（含查询型与会话状态查询）。 */
const READONLY_PRAGMAS = new Set([
    'application_id',
    'auto_vacuum',
    'cell_size_check',
    'collation_list',
    'compile_options',
    'data_version',
    'database_list',
    'encoding',
    'freelist_count',
    'function_list',
    'journal_mode',
    'legacy_file_format',
    'mmap_size',
    'module_list',
    'page_count',
    'page_size',
    'pragma_list',
    'schema_version',
    'sqlite_version',
    'user_version',
]);
/** 允许带一个标识符参数的只读内省 PRAGMA。 */
const READONLY_PRAGMAS_WITH_ARG = new Set([
    'foreign_key_check',
    'foreign_key_list',
    'index_info',
    'index_list',
    'index_xinfo',
    'integrity_check',
    'quick_check',
    'table_info',
    'table_list',
    'table_xinfo',
]);
function isWordCode(code) {
    return ((code >= 48 && code <= 57)
        || (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122)
        || code === 95
        || code === 36);
}
function isWordChar(ch) {
    return ch !== undefined && ch.length > 0 && isWordCode(ch.charCodeAt(0));
}
/**
 * PostgreSQL 只有 `E'…'` / `e'…'` 会把反斜杠当单引号转义；普通 `'…'` 与
 * `U&'…'`（Unicode 逃逸串只认 `''` 转义单引号，且 `UESCAPE '!'` 可使字面量 `\` 合法）
 * 都绝不把 `\'` 当转义引号。
 */
function isPostgresEscapeString(sql, quoteIndex) {
    const prev = sql[quoteIndex - 1];
    return (prev === 'E' || prev === 'e') && !isWordChar(sql[quoteIndex - 2]);
}
/**
 * MySQL 要求 `--` 后紧跟空白、控制字符或输入结束才构成行注释，
 * 否则 `--1` 会被解析为双负号运算。
 */
function isMysqlDashComment(sql, dashIndex) {
    const after = dashIndex + 2;
    if (after >= sql.length)
        return true;
    const code = sql.charCodeAt(after);
    return code <= 0x20 || code === 0x7f;
}
/** 匹配 PostgreSQL 的 `$$` 或 `$tag$` dollar-quote 起始标签。 */
function matchDollarTag(sql, start) {
    if (isWordChar(sql[start - 1]))
        return undefined;
    if (sql[start + 1] === '$')
        return '$$';
    const first = sql[start + 1];
    if (first === undefined)
        return undefined;
    const firstCode = first.charCodeAt(0);
    if (!((firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122) || firstCode === 95))
        return undefined;
    let j = start + 2;
    while (j < sql.length) {
        const code = sql.charCodeAt(j);
        if (code !== 95 && (code < 48 || code > 57) && (code < 65 || code > 90) && (code < 97 || code > 122))
            break;
        j += 1;
    }
    if (sql[j] === '$')
        return sql.slice(start, j + 1);
    return undefined;
}
/** 跳过单/双引号或反引号字面量（支持双写转义与可选反斜杠转义），返回消费后的下标。 */
function skipQuotedLiteral(sql, start, quote, backslashEscapes) {
    const len = sql.length;
    const qc = quote.charCodeAt(0);
    let i = start + 1;
    if (!backslashEscapes) {
        // 短字面量（标识符、枚举值等常见串）先 charCode 扫 40 字符小窗口，避免 indexOf 跨界调用开销；
        // 超出窗口的长字面量交给原生 indexOf 跳转，不逐字符扫完长串。
        const limit = Math.min(len, start + 41);
        while (i < limit) {
            if (sql.charCodeAt(i) === qc) {
                if (sql.charCodeAt(i + 1) === qc) {
                    i += 2;
                    continue;
                }
                return i + 1;
            }
            i += 1;
        }
        while (i < len) {
            const close = sql.indexOf(quote, i);
            if (close === -1)
                return len;
            if (sql[close + 1] === quote) {
                i = close + 2;
                continue;
            }
            return close + 1;
        }
        return len;
    }
    // 反斜杠模式同样先扫 40 字符窗口，再回退 indexOf 跳转。
    const bsLimit = Math.min(len, start + 41);
    while (i < bsLimit) {
        const c = sql.charCodeAt(i);
        if (c === 92) {
            i += 2;
            continue;
        }
        if (c === qc) {
            if (sql.charCodeAt(i + 1) === qc) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    while (i < len) {
        const q = sql.indexOf(quote, i);
        const bs = sql.indexOf('\\', i);
        if (q === -1 && bs === -1)
            return len;
        if (bs !== -1 && (q === -1 || bs < q)) {
            i = bs + 2;
            continue;
        }
        if (sql[q + 1] === quote) {
            i = q + 2;
            continue;
        }
        return q + 1;
    }
    return len;
}
/** 与 JS /\s/ 完全一致的空白字符编码判断。 */
function isWhiteSpaceCode(code) {
    if (code < 128)
        return code === 32 || (code >= 9 && code <= 13);
    return (code === 0xa0
        || code === 0x1680
        || (code >= 0x2000 && code <= 0x200a)
        || code === 0x2028
        || code === 0x2029
        || code === 0x202f
        || code === 0x205f
        || code === 0x3000
        || code === 0xfeff);
}
/** 检查普通文本区间 [from, to) 是否含非空白字符：找到首个非空白即停，不 slice 不跑正则。 */
function hasNonWhitespace(sql, from, to) {
    for (let p = from; p < to; p++) {
        if (!isWhiteSpaceCode(sql.charCodeAt(p)))
            return true;
    }
    return false;
}
const SPECIAL_RE_CACHE = [];
/** 各引擎下所有可能开启特殊分支的起始字符（字符类正则），用于一次性跳过普通 SQL 文本。 */
function specialCharRegex(hashComment, mysqlConditional, oracle, bracketIdent, dollarQuote) {
    const mask = (hashComment ? 1 : 0) | (mysqlConditional ? 2 : 0) | (oracle ? 4 : 0) | (bracketIdent ? 8 : 0) | (dollarQuote ? 16 : 0);
    const cached = SPECIAL_RE_CACHE[mask];
    if (cached !== undefined)
        return cached;
    // '-' 放在字符类末尾避免被解析为范围符；正斜杠与方括号无需出现在类中以外的转义。
    let cls = '/\'"`;';
    if (hashComment)
        cls += '#';
    if (mysqlConditional)
        cls += '*';
    if (oracle)
        cls += 'qQ';
    if (bracketIdent)
        cls += '\\[';
    if (dollarQuote)
        cls += '\\$';
    const re = new RegExp(`[${cls}-]`, 'g');
    SPECIAL_RE_CACHE[mask] = re;
    return re;
}
/**
 * 方言感知的单遍词法扫描：同时产出「去噪 SQL」与「顶层分号切分的原始语句数组」。
 *
 * 规则要点：
 * - 任何被剥离的注释、字符串、标识符都至少输出一个空格（或保留换行），绝不拼接相邻 token。
 * - MySQL / 未指定引擎时，条件注释（`/*!50000 ...`）仅剥离定界符，保留其中可执行 SQL。
 * - PostgreSQL 支持嵌套块注释，按深度配对起止定界符。
 * - `#` 仅在 MySQL 下视作行注释，PostgreSQL / SQLite / 未指定引擎保留 `#`（如 PG `#` / `#>` / `#>>` / `#-`）。
 * - 单引号始终支持 `''` 转义；反斜杠仅在 MySQL 或 PostgreSQL `E'…'` / `e'…'` 中转义。
 * - 双引号始终支持 `""` 转义；MySQL 可按 `mysqlDoubleQuoteBackslash` 切换默认/ANSI_QUOTES 语义。
 * - 反引号支持双反引号 `` `` `` 转义，绝不认反斜杠转义。
 * - 方括号 `[...]` 仅在 SQLite / 未指定引擎下视作引号标识符；PG / MySQL 保留为普通字符。
 * - Dollar-quote `$tag$...$tag$` 仅在 PostgreSQL / 未指定引擎下生效。
 */
function scanSql(sql, engine, options, collect = { stripped: true, statements: true }) {
    const mysqlDoubleQuoteBackslash = options?.mysqlDoubleQuoteBackslash ?? true;
    const supportsMysqlConditional = engine === 'mysql' || engine === undefined;
    const supportsNestedBlockComment = engine === 'postgres';
    const supportsHashComment = engine === 'mysql';
    const supportsBracketIdent = engine === 'sqlite' || engine === undefined;
    const supportsDollarQuote = engine === 'postgres' || engine === undefined;
    const specialRe = specialCharRegex(supportsHashComment, supportsMysqlConditional, engine === 'oracle', supportsBracketIdent, supportsDollarQuote);
    const wantStripped = collect.stripped;
    const wantStatements = collect.statements;
    const parts = [];
    const statements = [];
    let stmtStart = 0;
    let segmentHasToken = false;
    let mysqlConditionalDepth = 0;
    // 上一次特殊 token 之后尚未输出的普通文本起点（同时用于 out 切片与空白判断）
    let plainStart = 0;
    let i = 0;
    // 批量输出 [plainStart, spanStart) 的普通原文，并用 replacement 替代 [spanStart, nextIndex) 的特殊 token。
    // 避免逐字符 out += ch 与逐字符 /\s/.test(ch)，注释与字面量之间的普通 SQL 直接整块切片拷贝。
    const emitToken = (spanStart, replacement, nextIndex) => {
        if (wantStatements && !segmentHasToken && spanStart > plainStart) {
            if (hasNonWhitespace(sql, plainStart, spanStart))
                segmentHasToken = true;
        }
        if (wantStripped) {
            if (spanStart > plainStart)
                parts.push(sql.slice(plainStart, spanStart));
            parts.push(replacement);
            plainStart = nextIndex;
        }
        else if (wantStatements) {
            plainStart = nextIndex;
        }
    };
    while (i < sql.length) {
        const ch = sql[i];
        const next = sql[i + 1];
        if (ch === '-' && next === '-' && (engine !== 'mysql' || isMysqlDashComment(sql, i))) {
            const nl = sql.indexOf('\n', i + 2);
            const nextI = nl === -1 ? sql.length : nl + 1;
            emitToken(i, nl === -1 ? ' ' : '\n', nextI);
            i = nextI;
            continue;
        }
        if (supportsHashComment && ch === '#') {
            const nl = sql.indexOf('\n', i + 1);
            const nextI = nl === -1 ? sql.length : nl + 1;
            emitToken(i, nl === -1 ? ' ' : '\n', nextI);
            i = nextI;
            continue;
        }
        if (ch === '/' && next === '*') {
            const tokenStart = i;
            if (supportsMysqlConditional && sql[i + 2] === '!') {
                mysqlConditionalDepth += 1;
                i += 3;
                while (i < sql.length && sql[i] >= '0' && sql[i] <= '9')
                    i += 1;
                emitToken(tokenStart, ' ', i);
                continue;
            }
            if (supportsNestedBlockComment) {
                let depth = 1;
                i += 2;
                while (i < sql.length && depth > 0) {
                    const open = sql.indexOf('/*', i);
                    const close = sql.indexOf('*/', i);
                    if (close === -1) {
                        i = sql.length;
                        break;
                    }
                    if (open !== -1 && open < close) {
                        depth += 1;
                        i = open + 2;
                    }
                    else {
                        depth -= 1;
                        i = close + 2;
                    }
                }
                emitToken(tokenStart, ' ', i);
                continue;
            }
            const close = sql.indexOf('*/', i + 2);
            i = close === -1 ? sql.length : close + 2;
            emitToken(tokenStart, ' ', i);
            continue;
        }
        if (mysqlConditionalDepth > 0 && ch === '*' && next === '/') {
            mysqlConditionalDepth -= 1;
            emitToken(i, ' ', i + 2);
            i += 2;
            continue;
        }
        // Oracle q'[...]' and nq'!...!' literals can contain apostrophes and
        // semicolons. The approval summary must split exactly where exec does.
        if (engine === 'oracle' && (ch === 'q' || ch === 'Q') && next === "'") {
            const open = sql[i + 2];
            if (!open || /\s/.test(open))
                throw new Error('Oracle q 引号的分隔符无效。');
            const end = sql.indexOf((ORACLE_Q_PAIRS[open] ?? open) + "'", i + 3);
            if (end < 0)
                throw new Error('Oracle q 引号未闭合。');
            if (wantStatements)
                segmentHasToken = true;
            emitToken(i, ' ', end + 2);
            i = end + 2;
            continue;
        }
        if (ch === "'") {
            if (wantStatements)
                segmentHasToken = true;
            const backslashEscapes = engine === 'mysql' || (engine === 'postgres' && isPostgresEscapeString(sql, i));
            const nextI = skipQuotedLiteral(sql, i, "'", backslashEscapes);
            emitToken(i, ' ', nextI);
            i = nextI;
            continue;
        }
        if (ch === '"') {
            if (wantStatements)
                segmentHasToken = true;
            const backslashEscapes = engine === 'mysql' && mysqlDoubleQuoteBackslash;
            const nextI = skipQuotedLiteral(sql, i, '"', backslashEscapes);
            emitToken(i, ' ', nextI);
            i = nextI;
            continue;
        }
        if (ch === '`') {
            if (wantStatements)
                segmentHasToken = true;
            const nextI = skipQuotedLiteral(sql, i, '`', false);
            emitToken(i, ' ', nextI);
            i = nextI;
            continue;
        }
        if (supportsBracketIdent && ch === '[') {
            if (wantStatements)
                segmentHasToken = true;
            const close = sql.indexOf(']', i + 1);
            const nextI = close === -1 ? sql.length : close + 1;
            emitToken(i, ' ', nextI);
            i = nextI;
            continue;
        }
        if (supportsDollarQuote && ch === '$') {
            const tag = matchDollarTag(sql, i);
            if (tag !== undefined) {
                if (wantStatements)
                    segmentHasToken = true;
                const bodyStart = i + tag.length;
                const end = sql.indexOf(tag, bodyStart);
                const nextI = end === -1 ? sql.length : end + tag.length;
                emitToken(i, ' ', nextI);
                i = nextI;
                continue;
            }
        }
        if (ch === ';') {
            emitToken(i, ';', i + 1);
            if (wantStatements) {
                if (segmentHasToken) {
                    const piece = sql.slice(stmtStart, i).trim();
                    if (piece !== '')
                        statements.push(piece);
                }
                stmtStart = i + 1;
                segmentHasToken = false;
            }
            i += 1;
            continue;
        }
        // 普通文本直达下一个特殊起始字符，不再逐字符迭代。
        specialRe.lastIndex = i + 1;
        const nextSpecial = specialRe.exec(sql);
        i = nextSpecial === null ? sql.length : nextSpecial.index;
    }
    if (wantStatements) {
        if (!segmentHasToken && sql.length > plainStart && hasNonWhitespace(sql, plainStart, sql.length)) {
            segmentHasToken = true;
        }
        if (segmentHasToken) {
            const piece = sql.slice(stmtStart).trim();
            if (piece !== '')
                statements.push(piece);
        }
    }
    if (wantStripped && plainStart < sql.length)
        parts.push(sql.slice(plainStart));
    return { stripped: wantStripped ? parts.join('') : '', statements };
}
/**
 * 去掉字符串、引号标识符与注释，保留真实 SQL 关键字与分号。
 * 被剥离的片段始终用空白占位，避免相邻 token 粘连。
 */
export function stripSqlNoise(sql, engine) {
    return scanSql(sql, engine, undefined, STRIPPED_ONLY).stripped;
}
/**
 * 按引擎词法在顶层分号处切分 SQL 脚本，返回去首尾空白的原始语句列表
 * （自动跳过空段与纯注释段）。
 */
export function splitSqlStatements(sql, engine) {
    return scanSql(sql, engine, undefined, STATEMENTS_ONLY).statements;
}
/**
 * PRAGMA 白名单：只放行只读内省。
 *
 * SQLite 里 `PRAGMA name(value)` 与 `PRAGMA name = value` 完全等价，
 * 只拦等号会让 `PRAGMA foreign_keys(0)` / `PRAGMA writable_schema(1)`
 * 这类会改连接或库文件状态的调用漏过去，所以按名字白名单放行。
 */
function assertReadOnlyPragma(statement) {
    const match = /^pragma\s+(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*(.*)$/i.exec(statement);
    if (match === null)
        throw new Error('无法解析这条 PRAGMA，sql_query 只接受只读的 PRAGMA 内省语句。');
    const pragmaName = match[1].toLowerCase();
    const rest = match[2].trim();
    if (rest !== '' && /^[=(]/.test(rest)) {
        if (!READONLY_PRAGMAS_WITH_ARG.has(pragmaName)) {
            throw new Error('sql_query 不接受带参数的 PRAGMA ' + pragmaName.toUpperCase() + '（PRAGMA name(value) 与 name=value 等价，会改连接或数据库状态）。请用 sql_exec。');
        }
        return;
    }
    if (!READONLY_PRAGMAS.has(pragmaName) && !READONLY_PRAGMAS_WITH_ARG.has(pragmaName)) {
        throw new Error('sql_query 只放行只读 PRAGMA 白名单（table_info / index_list / page_count / user_version 等），' + pragmaName.toUpperCase() + ' 不在白名单内。需要修改请用 sql_exec。');
    }
}
/**
 * 仅剥离 `EXPLAIN/DESCRIBE/DESC ANALYZE ...` 与 `EXPLAIN (ANALYZE, BUFFERS) ...` 头部的 `ANALYZE` 选项，
 * 保留被解释的语句体与其他位置的 `ANALYZE`，确保 `EXPLAIN/DESC ANALYZE DELETE ...`
 * 与独立 `ANALYZE` 仍会被拦下。
 */
function normalizeExplainHeader(statement) {
    const withOptions = EXPLAIN_OPTION_LIST.exec(statement);
    if (withOptions !== null) {
        const cleanedOptions = withOptions[2].replace(/\banalyze\b/gi, ' ');
        return withOptions[1] + cleanedOptions + withOptions[3] + statement.slice(withOptions[0].length);
    }
    return statement.replace(/^((?:explain|describe|desc)\s+)analyze(?=\s+\S)/i, '$1 ');
}
/** 取去噪文本中第一段非空语句（已保证至多一条非空语句时，避免整段 split + map 分配）。 */
function firstNonEmptyStatement(stripped) {
    let pos = 0;
    while (pos <= stripped.length) {
        const semi = stripped.indexOf(';', pos);
        const end = semi === -1 ? stripped.length : semi;
        const part = stripped.slice(pos, end).trim();
        if (part !== '')
            return part;
        if (semi === -1)
            break;
        pos = semi + 1;
    }
    return '';
}
function validateReadQueryPass(trimmed, engine, options) {
    const scan = scanSql(trimmed, engine, options);
    const cleanTrimmed = scan.stripped.trim();
    const leadingParens = cleanTrimmed.startsWith('(');
    const head = leadingParens ? cleanTrimmed.replace(/^(?:\(\s*)+/, '') : cleanTrimmed;
    const allowedHead = leadingParens ? PAREN_READ_KEYWORDS.test(head) : READ_KEYWORDS.test(head);
    if (!allowedHead) {
        throw new Error('sql_query 只接受只读语句（SELECT / PRAGMA / EXPLAIN / SHOW / DESCRIBE / WITH）。写操作请用 sql_exec。');
    }
    if (scan.statements.length > 1) {
        throw new Error('sql_query 一次只允许一条语句。');
    }
    const single = firstNonEmptyStatement(scan.stripped);
    const first = /^[a-z]+/i.exec(head)?.[0]?.toLowerCase() ?? '';
    if (engine === 'oracle' && ((first !== 'select' && first !== 'with') || /\.\s*nextval\b/i.test(single))) {
        throw new Error('Oracle sql_query 只接受 SELECT / WITH，不能推进序列。');
    }
    if (first === 'pragma') {
        assertReadOnlyPragma(single);
    }
    else if (first === 'show') {
        // SHOW 本身只读，不再扫写关键字（避免误伤 SHOW CREATE TABLE）。
    }
    else {
        const target = first === 'explain' || first === 'describe' || first === 'desc'
            ? normalizeExplainHeader(single)
            : single;
        if (/\binto\b/i.test(target))
            throw new Error('sql_query 不接受 SELECT INTO（写表或 OUTFILE），请用 sql_exec。');
        if (ROW_LOCK_CLAUSES.test(target)) {
            throw new Error('sql_query 不接受 FOR UPDATE/FOR SHARE 行锁查询，请用 sql_exec。');
        }
        const hit = WRITE_KEYWORDS.exec(target);
        if (hit !== null) {
            throw new Error('检测到写操作关键字 ' + hit[0].toUpperCase() + '，sql_query 只接受只读查询。写操作请用 sql_exec。');
        }
    }
}
/**
 * 校验只读查询：词法去噪后白名单开头 + 写关键字扫描 + 单语句 + PRAGMA 白名单。
 *
 * `engine` 决定反斜杠、注释与引号的方言规则；不传时按最保守的语义校验。
 * 在 MySQL 引擎下，由于无法预知会话是否启用了 `ANSI_QUOTES`，含 `\"` 的双引号片段会同时在
 * 两种模式下校验，任一模式检出多语句或写关键字即拒绝。
 */
export function assertReadQuery(sql, engine) {
    const trimmed = sql.trim();
    if (engine === 'mysql') {
        validateReadQueryPass(trimmed, engine, { mysqlDoubleQuoteBackslash: false });
        if (trimmed.includes('"') && trimmed.includes('\\')) {
            validateReadQueryPass(trimmed, engine, { mysqlDoubleQuoteBackslash: true });
        }
    }
    else {
        validateReadQueryPass(trimmed, engine);
    }
    return trimmed.replace(/;+\s*$/, '').trim();
}
function isCursorEligibleQueryPass(trimmed, engine, options) {
    const scan = scanSql(trimmed, engine, options);
    if (scan.statements.length !== 1)
        return false;
    const cleanTrimmed = scan.stripped.trim();
    if (cleanTrimmed === '')
        return false;
    const head = cleanTrimmed.startsWith('(') ? cleanTrimmed.replace(/^(?:\(\s*)+/, '') : cleanTrimmed;
    if (!CURSOR_ELIGIBLE_KEYWORDS.test(head))
        return false;
    const single = firstNonEmptyStatement(scan.stripped);
    if (single === '')
        return false;
    if (/\binto\b/i.test(single))
        return false;
    if (ROW_LOCK_CLAUSES.test(single))
        return false;
    if (WRITE_KEYWORDS.test(single))
        return false;
    return true;
}
/**
 * 判断一条只读查询是否适合走游标/子查询分页（`SELECT` / `WITH` / `VALUES` / `TABLE`）。
 *
 * 仅对单条只读结果集查询返回 `true`；对 `EXPLAIN` / `SHOW` / `DESCRIBE` / `DESC` / `PRAGMA`、
 * 空串、多语句以及任何包含写关键字、`INTO` 或行锁子句的 SQL 均保守返回 `false`。
 */
export function isCursorEligibleQuery(sql, engine) {
    const trimmed = sql.trim();
    if (trimmed === '')
        return false;
    if (engine === 'mysql') {
        if (!isCursorEligibleQueryPass(trimmed, engine, { mysqlDoubleQuoteBackslash: false }))
            return false;
        if (trimmed.includes('"') && trimmed.includes('\\')) {
            return isCursorEligibleQueryPass(trimmed, engine, { mysqlDoubleQuoteBackslash: true });
        }
        return true;
    }
    return isCursorEligibleQueryPass(trimmed, engine);
}
// 只读占位 token 复用同一实例（tokens 数组仅在模块内部只读消费，不对外暴露）。
const PAREN_TOKEN = { type: 'paren' };
const COMMA_TOKEN = { type: 'comma' };
/**
 * 从已去噪的 SQL 中提取顶层（括号深度 0）的词元序列，并将每个顶层 `(...)` 块折叠成单个 `paren` 占位符。
 *
 * 这样 CTE 内部或 `SET col = (SELECT ... WHERE ...)` 子查询里的 `WHERE` 永远不会混入顶层，
 * 避免被误判成外层 `DELETE` / `UPDATE` 的 `WHERE` 条件。
 */
function extractTopLevelTokens(cleaned) {
    const tokens = [];
    let depth = 0;
    let i = 0;
    while (i < cleaned.length) {
        const ch = cleaned[i];
        if (ch === '(') {
            if (depth === 0)
                tokens.push(PAREN_TOKEN);
            depth += 1;
            i += 1;
            continue;
        }
        if (ch === ')') {
            if (depth > 0)
                depth -= 1;
            i += 1;
            continue;
        }
        if (depth > 0) {
            i += 1;
            continue;
        }
        if (ch === ',') {
            tokens.push(COMMA_TOKEN);
            i += 1;
            continue;
        }
        if (isWordCode(cleaned.charCodeAt(i))) {
            const start = i;
            while (i < cleaned.length && isWordCode(cleaned.charCodeAt(i)))
                i += 1;
            tokens.push({
                type: 'word',
                value: cleaned.slice(start, i).toLowerCase(),
                dotPrefixed: start > 0 && cleaned[start - 1] === '.',
            });
            continue;
        }
        i += 1;
    }
    return tokens;
}
function isWordToken(token, expected) {
    if (token === undefined || token.type !== 'word')
        return false;
    return expected === undefined || token.value === expected;
}
/**
 * 定位顶层主语句动词在 `tokens` 中的下标。
 *
 * 若语句以 `WITH` 开头，则跳过 `[RECURSIVE]` 与各个 CTE 定义（`[name] [(cols)] AS [[NOT] MATERIALIZED] (...)`
 * 以及可选的 PostgreSQL `SEARCH`/`CYCLE` 子句），返回 CTE 之后的主语句动词下标。
 */
function findMainVerbIndex(tokens) {
    const first = tokens[0];
    if (first === undefined || first.type !== 'word')
        return -1;
    if (first.value !== 'with')
        return 0;
    let idx = 1;
    if (isWordToken(tokens[idx], 'recursive'))
        idx += 1;
    while (idx < tokens.length) {
        if (isWordToken(tokens[idx]) && !isWordToken(tokens[idx], 'as'))
            idx += 1;
        if (tokens[idx]?.type === 'paren')
            idx += 1;
        if (!isWordToken(tokens[idx], 'as'))
            break;
        idx += 1;
        if (isWordToken(tokens[idx], 'not'))
            idx += 1;
        if (isWordToken(tokens[idx], 'materialized'))
            idx += 1;
        if (tokens[idx]?.type !== 'paren')
            break;
        idx += 1;
        while (idx < tokens.length) {
            const token = tokens[idx];
            if (token.type === 'comma')
                break;
            if (token.type === 'word' && !token.dotPrefixed && MAIN_AFTER_WITH_VERBS.has(token.value))
                break;
            idx += 1;
        }
        if (tokens[idx]?.type === 'comma') {
            idx += 1;
            continue;
        }
        break;
    }
    return idx < tokens.length && tokens[idx].type === 'word' ? idx : -1;
}
function analyzeStatementRisk(cleaned, statementIndex) {
    const tokens = extractTopLevelTokens(cleaned);
    const first = tokens[0];
    if (first === undefined || first.type !== 'word')
        return undefined;
    if (first.value === 'drop') {
        let objIdx = 1;
        const second = tokens[objIdx];
        if (second?.type === 'word' && (second.value === 'temporary' || second.value === 'temp')) {
            objIdx += 1;
        }
        const obj = tokens[objIdx];
        if (obj?.type === 'word' && obj.value === 'database') {
            return {
                statementIndex,
                kind: 'drop',
                message: `第 ${statementIndex} 条语句包含不可逆的 DROP DATABASE 操作（将永久删除数据库）`,
            };
        }
        if (obj?.type === 'word' && obj.value === 'schema') {
            return {
                statementIndex,
                kind: 'drop',
                message: `第 ${statementIndex} 条语句包含不可逆的 DROP SCHEMA 操作（将永久删除 Schema）`,
            };
        }
        if (obj?.type === 'word' && obj.value === 'table') {
            return {
                statementIndex,
                kind: 'drop',
                message: `第 ${statementIndex} 条语句包含不可逆的 DROP TABLE 操作（将永久删除对象）`,
            };
        }
        return {
            statementIndex,
            kind: 'drop',
            message: `第 ${statementIndex} 条语句包含不可逆的 DROP 操作（将永久删除对象）`,
        };
    }
    if (first.value === 'truncate') {
        return {
            statementIndex,
            kind: 'truncate',
            message: `第 ${statementIndex} 条语句包含不可逆的 TRUNCATE 操作（将清空整张表）`,
        };
    }
    const verbIdx = findMainVerbIndex(tokens);
    if (verbIdx === -1)
        return undefined;
    const verbToken = tokens[verbIdx];
    if (verbToken.type !== 'word')
        return undefined;
    if (verbToken.value === 'delete' || verbToken.value === 'update') {
        let hasTopLevelWhere = false;
        for (let t = verbIdx + 1; t < tokens.length; t++) {
            const token = tokens[t];
            if (token.type === 'word' && !token.dotPrefixed && token.value === 'where') {
                hasTopLevelWhere = true;
                break;
            }
        }
        if (!hasTopLevelWhere) {
            if (verbToken.value === 'delete') {
                return {
                    statementIndex,
                    kind: 'delete_without_where',
                    message: `第 ${statementIndex} 条语句为无 WHERE 条件的 DELETE（将删除整张表所有行）`,
                };
            }
            return {
                statementIndex,
                kind: 'update_without_where',
                message: `第 ${statementIndex} 条语句为无 WHERE 条件的 UPDATE（将修改整张表所有行）`,
            };
        }
    }
    return undefined;
}
// 对已经去噪的语句列表逐条评估风险（供 summarizeWriteScript 复用已去噪结果）。
function analyzeStrippedStatements(cleanedList) {
    const warnings = [];
    cleanedList.forEach((cleaned, index) => {
        if (cleaned.trim() === '')
            return;
        const warning = analyzeStatementRisk(cleaned, index + 1);
        if (warning !== undefined)
            warnings.push(warning);
    });
    return warnings;
}
/**
 * 扫描写操作脚本中的高危语句：`DROP`、`TRUNCATE` 以及缺少顶层 `WHERE` 条件的 `DELETE` / `UPDATE`。
 *
 * 先按方言切分语句并剥离注释、字符串与引号标识符，再折叠顶层括号块，避免注释/字面量伪造
 * 或 CTE/子查询内的 `WHERE` 掩盖外层全表删改。
 */
export function analyzeWriteRisks(sql, engine) {
    const statements = splitSqlStatements(sql.trim(), engine);
    return analyzeStrippedStatements(statements.map((statement) => stripSqlNoise(statement, engine)));
}
/**
 * 把一段写操作脚本压成审批卡可读的摘要。
 *
 * 关键点：按方言切分后逐条列出每条语句，并在开头高亮展示高危风险提示与语句类型统计。
 * 即使脚本体被省略，第二条、第 N 条语句的 DROP / DELETE 也不会从审批文本里消失。
 */
export function summarizeWriteScript(sql, engine) {
    const trimmed = sql.trim();
    const rawStatements = splitSqlStatements(trimmed, engine);
    const cleanedList = rawStatements.map((statement) => stripSqlNoise(statement, engine));
    const statements = rawStatements
        .map((statement, index) => {
        const cleaned = cleanedList[index].replace(/\s+/g, ' ').trim();
        return cleaned !== '' ? cleaned : statement.replace(/\s+/g, ' ').trim();
    })
        .filter((part) => part !== '');
    const effective = statements.length === 0 ? ['(空语句)'] : statements;
    const tally = new Map();
    for (const statement of effective) {
        const keyword = /^[(\s]*([a-z]+)/i.exec(statement)?.[1]?.toUpperCase() ?? '?';
        tally.set(keyword, (tally.get(keyword) ?? 0) + 1);
    }
    const lines = [];
    // 复用上面已切分、已去噪的结果，不再重复扫描整段脚本。
    const risks = analyzeStrippedStatements(cleanedList);
    if (risks.length > 0) {
        lines.push('⚠️ 高危提示：');
        for (const risk of risks.slice(0, MAX_WRITE_RISK_DISPLAY)) {
            lines.push('  - ' + risk.message);
        }
        if (risks.length > MAX_WRITE_RISK_DISPLAY) {
            lines.push('  …另有 ' + (risks.length - MAX_WRITE_RISK_DISPLAY) + ' 条高危提示');
        }
    }
    lines.push('共 ' + effective.length + ' 条语句：');
    effective.slice(0, 100).forEach((statement, index) => {
        lines.push('  ' + (index + 1) + '. ' + (statement.length > 120 ? statement.slice(0, 120) + '…' : statement));
    });
    if (effective.length > 100)
        lines.push('  …另有 ' + (effective.length - 100) + ' 条语句');
    lines.push('语句类型：' + [...tally.entries()].map(([keyword, count]) => keyword + '×' + count).join('，'));
    if (trimmed.length <= 800) {
        lines.push('', '完整 SQL：' + trimmed);
    }
    else {
        lines.push('', '完整 SQL 共 ' + trimmed.length + ' 个字符，见本次工具调用参数。');
    }
    return lines.join('\n');
}
