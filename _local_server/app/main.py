from pathlib import Path
import re
import uuid
import sqlite3
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from typing import Optional

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import pandas as pd
import sqlglot

SESSIONS_DIR = Path("./sessions")
SESSIONS_DIR.mkdir(exist_ok=True)

app = FastAPI(title="QueryViz API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

executor = ThreadPoolExecutor(max_workers=4)


def session_db_path(session_id: str) -> Path:
    return SESSIONS_DIR / f"{session_id}.db"


# ── Helpers ────────────────────────────────────────────────────────────

def _safe_sql(expr) -> str:
    if expr is None:
        return ''
    try:
        return expr.sql()
    except Exception:
        return str(expr)


def _extract_stages(parsed) -> list:
    """Return SQL clauses in true execution order for the pipeline view.

    sqlglot 30.x notes:
      - FROM clause key is 'from_' (not 'from', which is a Python keyword)
      - JOINs are in parsed.args['joins'] as a list
      - LIMIT value is in limit.args['expression'], not limit.this
      - JOIN table name is j.this.name; ON condition is j.args.get('on').sql()
    """
    stages = []
    try:
        # 1. FROM
        from_exp = parsed.args.get('from_')
        if from_exp:
            tbls = [t.name for t in from_exp.find_all(sqlglot.exp.Table) if t.name]
            detail = ', '.join(tbls) if tbls else _safe_sql(from_exp)
            stages.append({'type': 'FROM', 'detail': detail, 'order': 1})

        # 2. JOINs — each join gets its own stage so they animate one by one
        for j in parsed.args.get('joins') or []:
            join_tbl = j.this.name if (j.this and j.this.name) else ''
            on = j.args.get('on')
            detail = join_tbl
            if on:
                detail += f' ON {_safe_sql(on)}'
            side = (j.args.get('side') or '').strip()
            kind = (j.args.get('kind') or '').strip()
            parts = [p for p in [side, kind, 'JOIN'] if p]
            join_type = ' '.join(parts)
            stages.append({'type': join_type, 'detail': detail, 'order': 2})

        # 3. WHERE
        where = parsed.args.get('where')
        if where:
            stages.append({'type': 'WHERE', 'detail': _safe_sql(where.this), 'order': 3})

        # 4. GROUP BY
        group = parsed.args.get('group')
        if group:
            exprs = getattr(group, 'expressions', None) or []
            detail = ', '.join(_safe_sql(e) for e in exprs) if exprs else _safe_sql(group)
            stages.append({'type': 'GROUP BY', 'detail': detail, 'order': 4})

        # 5. HAVING
        having = parsed.args.get('having')
        if having:
            stages.append({'type': 'HAVING', 'detail': _safe_sql(having.this), 'order': 5})

        # 5.5. WINDOW FUNCTIONS — evaluated after HAVING, before final projection
        win_nodes = list(parsed.find_all(sqlglot.exp.Window))
        if win_nodes:
            win_funcs = list(dict.fromkeys(
                type(w.this).__name__.upper() for w in win_nodes if w.this
            ))
            stages.append({'type': 'WINDOW', 'detail': ', '.join(win_funcs[:4]), 'order': 5.5})

        # 6. SELECT — runs AFTER all filtering/grouping
        sel_exprs = parsed.args.get('expressions') or []
        if sel_exprs:
            stages.append({'type': 'SELECT', 'detail': ', '.join(_safe_sql(e) for e in sel_exprs), 'order': 6})

        # 7. ORDER BY
        order = parsed.args.get('order')
        if order:
            exprs = getattr(order, 'expressions', None) or []
            detail = ', '.join(_safe_sql(e) for e in exprs) if exprs else _safe_sql(order)
            stages.append({'type': 'ORDER BY', 'detail': detail, 'order': 7})

        # 8. LIMIT  (value lives in limit.args['expression'], not limit.this)
        limit = parsed.args.get('limit')
        if limit:
            val = limit.args.get('expression') or limit.args.get('this')
            stages.append({'type': 'LIMIT', 'detail': _safe_sql(val), 'order': 8})

    except Exception:
        pass  # return whatever stages were collected so far

    return stages


def _is_inside_window(node) -> bool:
    """Walk up the parent chain; return True if any ancestor is a Window expression."""
    p = getattr(node, 'parent', None)
    while p is not None:
        if isinstance(p, sqlglot.exp.Window):
            return True
        p = getattr(p, 'parent', None)
    return False


def _extract_aggs(parsed) -> list:
    """Return aggregate functions from SELECT, excluding those inside window functions."""
    AGG_MAP = {
        sqlglot.exp.Sum:   'SUM',
        sqlglot.exp.Count: 'COUNT',
        sqlglot.exp.Avg:   'AVG',
        sqlglot.exp.Min:   'MIN',
        sqlglot.exp.Max:   'MAX',
    }
    aggs = []
    try:
        for expr in parsed.args.get('expressions') or []:
            alias = getattr(expr, 'alias', '') or ''
            for cls, name in AGG_MAP.items():
                for agg_node in expr.find_all(cls):
                    if _is_inside_window(agg_node):
                        continue  # window-level SUM/AVG etc., not a grouping aggregate
                    inner = agg_node.this
                    # sqlglot wraps COUNT(DISTINCT x) as Count(this=Distinct(...))
                    distinct = isinstance(inner, sqlglot.exp.Distinct)
                    if distinct and getattr(inner, 'expressions', None):
                        inner = inner.expressions[0]
                    aggs.append({
                        'func': name,
                        'distinct': distinct,
                        'args': _safe_sql(inner) if inner else '*',
                        'alias': alias,
                    })
    except Exception:
        pass
    return aggs


def _extract_ctes(parsed) -> list:
    """Return each CTE defined in the WITH clause, including its own execution stages."""
    ctes = []
    try:
        with_exp = parsed.args.get('with_')
        if with_exp:
            for cte in (with_exp.expressions or []):
                inner_tbls = [t.name for t in cte.this.find_all(sqlglot.exp.Table) if t.name]
                cte_stages = _extract_stages(cte.this) if cte.this else []
                ctes.append({
                    'name': cte.alias,
                    'tables': inner_tbls,
                    'query': cte.this.sql()[:140],
                    'stages': cte_stages,
                })
    except Exception:
        pass
    return ctes


_WIN_NAMES = {
    'RowNumber': 'ROW_NUMBER', 'Rank': 'RANK', 'DenseRank': 'DENSE_RANK',
    'Lag': 'LAG', 'Lead': 'LEAD', 'FirstValue': 'FIRST_VALUE',
    'LastValue': 'LAST_VALUE', 'NthValue': 'NTH_VALUE', 'Ntile': 'NTILE',
    'PercentRank': 'PERCENT_RANK', 'CumeDist': 'CUME_DIST',
    'Sum': 'SUM', 'Avg': 'AVG', 'Count': 'COUNT', 'Min': 'MIN', 'Max': 'MAX',
}


def _extract_windows(parsed) -> list:
    """Return each window function from the outer SELECT clause."""
    windows = []
    try:
        for expr in parsed.args.get('expressions') or []:
            alias = getattr(expr, 'alias', '') or ''
            for win in expr.find_all(sqlglot.exp.Window):
                func = win.this
                func_name = _WIN_NAMES.get(type(func).__name__, type(func).__name__.upper())
                func_args = _safe_sql(func.this) if func and func.this else ''
                pb = win.args.get('partition_by') or []
                if not isinstance(pb, list):
                    pb = getattr(pb, 'expressions', []) or []
                pb_list = [_safe_sql(e) for e in pb]
                ord_exp = win.args.get('order')
                ord_list = [_safe_sql(e) for e in getattr(ord_exp, 'expressions', [])] if ord_exp else []
                windows.append({
                    'func': func_name,
                    'args': func_args,
                    'partition_by': pb_list,
                    'order_by': ord_list,
                    'alias': alias,
                })
    except Exception:
        pass
    return windows


def _analyze_performance(parsed) -> list:
    """Static-analyse the AST and return findings sorted by estimated cost weight."""
    findings = []

    def add(op, level, weight, reason, concept, tip):
        findings.append({
            'operation': op,
            'level': level,        # 'low' | 'medium' | 'high' | 'critical'
            'weight': weight,      # 0-100, used for sort + bar width
            'reason': reason,
            'concept': concept,
            'tip': tip,
        })

    try:
        sql_text = _safe_sql(parsed).upper()
        joins = parsed.args.get('joins') or []
        where = parsed.args.get('where')
        from_exp = parsed.args.get('from_')
        with_exp = parsed.args.get('with_')
        cte_count = len(with_exp.expressions) if with_exp else 0

        # ── CRITICAL ──────────────────────────────────────────────────

        # Correlated subquery in WHERE / HAVING
        for clause_name, clause in [('WHERE', parsed.args.get('where')),
                                     ('HAVING', parsed.args.get('having'))]:
            if clause and list(clause.find_all(sqlglot.exp.Subquery)):
                add(
                    f'Correlated subquery in {clause_name}',
                    'critical', 95,
                    f'Re-executes the inner query once per row in the outer result — O(n²) complexity.',
                    'A correlated subquery references columns from the outer query inside its body. '
                    'Because it depends on each outer row, the database cannot evaluate it once and cache '
                    'the result — it must re-run it for every row scanned.',
                    'Rewrite as a CTE + JOIN, or use EXISTS / NOT EXISTS which the planner can often '
                    'convert to a semi-join and execute in a single pass.',
                )

        # CROSS JOIN or JOIN missing ON
        for j in joins:
            kind = (j.args.get('kind') or '').upper()
            on = j.args.get('on')
            using = j.args.get('using')
            natural = kind == 'NATURAL'
            if kind == 'CROSS' or (not on and not using and not natural):
                tbl = getattr(j.this, 'name', '?')
                add(
                    f'CROSS JOIN / missing ON ({tbl})',
                    'critical', 99,
                    'Produces every combination of rows — result size is m × n before any filter.',
                    'A CROSS JOIN (or a JOIN with no ON / USING clause) creates a Cartesian product. '
                    'For two tables with 1 000 rows each the result has 1 000 000 rows. Each additional '
                    'unfiltered table multiplies the size again.',
                    'Add an ON condition that equates a foreign key in one table to a primary key in the '
                    'other. Use CROSS JOIN only when you truly want every combination.',
                )

        # ── HIGH ──────────────────────────────────────────────────────

        # NOT IN with subquery
        if 'NOT IN' in sql_text and 'SELECT' in sql_text:
            # Confirm the NOT IN actually wraps a subquery via AST
            for node in (parsed.find_all(sqlglot.exp.Not) or []):
                inner_in = next(node.find_all(sqlglot.exp.In), None)
                if inner_in and inner_in.args.get('query'):
                    add(
                        'NOT IN with subquery',
                        'high', 70,
                        'Forces a full membership check and silently returns no rows if the subquery produces any NULL.',
                        'NOT IN evaluates as UNKNOWN (not TRUE) for every row when the subquery contains even one NULL, '
                        'so the entire outer query returns empty — a frequent and hard-to-spot bug. '
                        'Performance-wise the engine must compare each outer row against the full inner result set.',
                        'Replace with NOT EXISTS (handles NULLs correctly, supports index-driven semi-joins) '
                        'or LEFT JOIN … WHERE right_key IS NULL.',
                    )
                    break

        # Subquery in FROM (derived table)
        if from_exp and isinstance(from_exp.this, sqlglot.exp.Subquery):
            add(
                'Subquery in FROM (derived table)',
                'high', 62,
                'The inner query fully executes and spills to a temporary result before the outer query starts — no indexes on the temp set.',
                'A subquery in the FROM clause (also called a derived table or inline view) is materialised: '
                'the engine runs the inner SELECT, writes the result to memory or a temp table, then lets '
                'the outer query read that snapshot. Unlike a real table, the temp result has no indexes '
                'and no statistics for the planner.',
                'Move it into a named CTE (WITH … AS …). The query reads the same way but '
                'the planner can sometimes inline or optimise CTEs, and the intent is clearer.',
            )

        # LIKE with leading wildcard
        for like in parsed.find_all(sqlglot.exp.Like):
            pat = like.expression
            if isinstance(pat, sqlglot.exp.Literal):
                val = (pat.this or '')
                if isinstance(val, str) and val.startswith('%'):
                    add(
                        "LIKE '%…' (leading wildcard)",
                        'high', 65,
                        'Cannot use a B-tree index — every row must be read and compared.',
                        "A B-tree index is ordered by the column's prefix. A pattern starting with % "
                        "means any prefix can match, so the engine cannot narrow the search range — it "
                        "must scan the entire column value by value.",
                        "For full-text search use a full-text index (FTS5 in SQLite, GIN/tsvector in "
                        "PostgreSQL). For suffix search, store and index the reversed string. For "
                        "prefix search, rewrite as LIKE 'prefix%' (no leading wildcard).",
                    )
                    break  # one finding per query is enough

        # Many-table JOINs
        if len(joins) >= 3:
            add(
                f'{len(joins)}-table JOIN chain',
                'high', 55,
                'The planner must search a rapidly growing space of join orderings — a bad choice causes exponential slowdown.',
                f'With {len(joins) + 1} tables there are {len(joins) + 1}! = '
                f'{__import__("math").factorial(len(joins) + 1):,} possible join orders. '
                'Most planners cap the search at ~8 tables and use heuristics beyond that, '
                'which can miss the optimal plan.',
                'Break the query into CTEs that pre-filter and pre-join subsets of tables. '
                'Smaller intermediate results give the planner fewer permutations to consider '
                'and let it use statistics on the materialised result.',
            )

        # ── MEDIUM ────────────────────────────────────────────────────

        # Window functions
        win_nodes = list(parsed.find_all(sqlglot.exp.Window))
        if win_nodes:
            sorts = set()
            for w in win_nodes:
                if w.args.get('partition_by'): sorts.add('PARTITION BY')
                if w.args.get('order'):        sorts.add('ORDER BY')
            sort_label = ' + '.join(sorted(sorts)) if sorts else 'sort pass'
            add(
                f'Window function ({sort_label})',
                'medium', 45,
                f'Each window requires sorting its partition — O(n log n) per partition.',
                'Window functions (RANK, ROW_NUMBER, SUM OVER, LAG, LEAD …) process rows in a '
                '"window" defined by PARTITION BY and ORDER BY. Before computing any value the '
                'engine must sort every partition, which is O(n log n) in partition size.',
                'Add a composite index on (PARTITION BY cols, ORDER BY cols) to let the engine '
                'read rows in the required order without a sort step.',
            )

        # Multiple CTEs
        if cte_count >= 2:
            add(
                f'{cte_count} CTEs (intermediate materialisation)',
                'medium', 38,
                'Each CTE is typically written to a temporary result set; downstream steps read a snapshot with no indexes.',
                'A WITH clause (Common Table Expression) is pre-computed before the outer query '
                'runs. Most databases materialise each CTE — write it to memory or a temp table — '
                'once per query execution. The result has no indexes and no column statistics.',
                'Push WHERE predicates inside each CTE to reduce the materialised row count. '
                'If a CTE is referenced only once, the planner may inline it automatically '
                '(PostgreSQL MATERIALIZED / NOT MATERIALIZED hints control this).',
            )
        elif cte_count == 1:
            add(
                'CTE (intermediate materialisation)',
                'low', 18,
                'The CTE result is materialised before the outer query runs.',
                'A CTE is a named temporary result evaluated once. The outer query reads '
                'this pre-computed snapshot rather than the base tables directly.',
                'Include only the columns and rows the outer query needs — '
                'filter and project inside the CTE body.',
            )

        # ORDER BY without LIMIT
        order = parsed.args.get('order')
        limit = parsed.args.get('limit')
        if order and not limit:
            add(
                'ORDER BY without LIMIT',
                'medium', 32,
                'Sorts the entire result set even if the caller only inspects the first few rows.',
                'ORDER BY triggers a full sort of the output rows. Without LIMIT the engine '
                'cannot use a "top-k heap" optimisation — it must compare and order every row '
                'before returning the first one, blocking result streaming.',
                'Add LIMIT N if you only need the top results. If you need all rows in order, '
                'create an index on the ORDER BY column(s) so rows are already stored in sequence.',
            )

        # GROUP BY + HAVING
        group = parsed.args.get('group')
        having = parsed.args.get('having')
        if group and having:
            add(
                'GROUP BY + HAVING (post-aggregation filter)',
                'medium', 28,
                'All groups are aggregated first, then HAVING discards the ones that fail — wasted aggregation work.',
                'GROUP BY collapses rows into groups and computes aggregate functions. '
                'HAVING then filters those already-computed groups. '
                'Conditions on raw column values belong in WHERE (before grouping); '
                'HAVING should only contain conditions on aggregate results like SUM or COUNT.',
                "Move non-aggregate filter conditions from HAVING to WHERE. "
                "For example: HAVING city = 'London' → WHERE city = 'London'.",
            )

        # SELECT DISTINCT
        if parsed.args.get('distinct'):
            add(
                'SELECT DISTINCT (deduplication pass)',
                'medium', 30,
                'Requires hashing or sorting the full result set to find and remove duplicates.',
                'DISTINCT forces the engine to compare every output row against all others. '
                'Depending on the strategy (hash or sort), this is O(n) memory or O(n log n) time '
                'and prevents the engine from streaming rows as they are produced.',
                'Investigate why duplicates appear. DISTINCT is often a symptom of a JOIN '
                'that fans out rows unintentionally — fixing the join condition or data model '
                'is cleaner than post-hoc deduplication.',
            )

        # ── LOW ───────────────────────────────────────────────────────

        # SELECT *
        exprs = parsed.args.get('expressions') or []
        if any(isinstance(e, sqlglot.exp.Star) for e in exprs):
            add(
                'SELECT * (full column projection)',
                'low', 14,
                'Fetches every column, including ones the application never uses — unnecessary I/O and network transfer.',
                'SELECT * reads and transmits all columns from all joined tables. '
                'For wide tables (many columns, large TEXT/BLOB fields) this significantly '
                'increases disk I/O, memory, and network cost. '
                'It also prevents covering-index optimisations where the engine could answer '
                'the query from the index alone without touching the table.',
                'List only the columns your application actually needs.',
            )

    except Exception:
        pass  # return whatever findings were collected before the error

    findings.sort(key=lambda x: x['weight'], reverse=True)
    return findings


# ── Routes ─────────────────────────────────────────────────────────────

@app.post("/api/session")
def create_session():
    session_id = uuid.uuid4().hex
    conn = sqlite3.connect(session_db_path(session_id))
    conn.close()
    return {"session_id": session_id}


@app.post("/api/upload")
async def upload_csv(files: list[UploadFile] = File(...), session_id: Optional[str] = Form(None)):
    if session_id is None:
        session_id = uuid.uuid4().hex
    db_path = session_db_path(session_id)
    conn = sqlite3.connect(db_path)
    try:
        for upload in files:
            filename = Path(upload.filename).stem
            df = pd.read_csv(upload.file)
            df.columns = [c.strip().replace(' ', '_').replace('-', '_') for c in df.columns]
            df.to_sql(filename, conn, if_exists='replace', index=False)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))
    finally:
        conn.close()

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
    tables = [r[0] for r in cur.fetchall()]
    meta = []
    for t in tables:
        cur.execute(f"SELECT COUNT(*) FROM '{t}'")
        rows = cur.fetchone()[0]
        cur.execute(f"PRAGMA table_info('{t}')")
        cols = [{'name': r[1], 'type': r[2]} for r in cur.fetchall()]
        meta.append({'name': t, 'rows': rows, 'columns': cols})
    conn.close()
    return {"session_id": session_id, "tables": meta}


@app.post("/api/parse")
async def parse_sql(sql: str = Form(...), session_id: Optional[str] = Form(None)):
    sql = strip_sql(sql)
    if not sql:
        return {"graph": {"nodes": [], "links": []}, "tables": [], "stages": [], "aggs": [], "ctes": [], "windows": []}
    try:
        parsed = sqlglot.parse_one(sql)
    except Exception as e:
        return {"error": str(e)}
    if parsed is None:
        return {"error": "Could not parse SQL"}

    # Pre-compute CTE metadata
    ctes_data = _extract_ctes(parsed)
    cte_names = {c['name'].lower() for c in ctes_data}
    ctes_by_name = {c['name'].lower(): c for c in ctes_data}

    nodes = []
    links = []
    alias_to_idx: dict = {}   # alias.lower() → node idx
    label_to_idx: dict = {}   # label.lower() → node idx (deduplication)

    def _add_table(name: str, alias: str) -> int:
        """Add a node; deduplicates by table name so CTEs referenced multiple times
        share the same node. Registers any new alias pointing to the existing node."""
        key = name.lower()
        if key in label_to_idx:
            idx = label_to_idx[key]
            if alias and alias.lower() not in alias_to_idx:
                alias_to_idx[alias.lower()] = idx
            return idx
        idx = len(nodes)
        is_cte = key in cte_names
        cte_info = ctes_by_name.get(key)
        nodes.append({
            'id': f't{idx}',
            'label': name,
            'alias': alias,
            'isCTE': is_cte,
            'cteTables': cte_info['tables'] if cte_info else [],
        })
        if alias:
            alias_to_idx[alias.lower()] = idx
        label_to_idx[key] = idx
        return idx

    def _add_link(src_id: str, tgt_id: str, label: str, on_sql: str = '') -> None:
        if src_id != tgt_id:
            links.append({'id': f'e{len(links)}', 'source': src_id,
                          'target': tgt_id, 'label': label, 'on': on_sql})

    def _process_from_joins(inner_parsed, primary_src_idx):
        """Extract the JOIN links inside a FROM…JOIN block and return the last table idx."""
        seen = set(alias_to_idx.keys())
        last_idx = primary_src_idx
        for j in inner_parsed.args.get('joins') or []:
            tbl = j.this
            if not tbl or not getattr(tbl, 'name', None):
                continue
            tbl_alias = (tbl.alias or tbl.name).lower()
            join_idx = _add_table(tbl.name, tbl.alias or tbl.name)
            parent_idx = primary_src_idx if primary_src_idx is not None else max(0, join_idx - 1)
            on = j.args.get('on')
            if on:
                on_sql = _safe_sql(on)
                for ref in re.findall(r'\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\.', on_sql):
                    ref_l = ref.lower()
                    if ref_l in seen and ref_l != tbl_alias and ref_l in alias_to_idx:
                        parent_idx = alias_to_idx[ref_l]
                        break
            seen.add(tbl_alias)
            last_idx = join_idx
            side = (j.args.get('side') or '').strip()
            kind = (j.args.get('kind') or '').strip()
            parts = [p for p in [side, kind, 'JOIN'] if p]
            _add_link(nodes[parent_idx]['id'], nodes[join_idx]['id'],
                      ' '.join(parts), _safe_sql(on))
        return last_idx

    # ── Step 1: Process each CTE in definition order ────────────────────
    # Use the already-parsed AST from the WITH clause directly — never re-parse
    # the truncated preview string, which breaks on long CTE bodies.
    with_exp = parsed.args.get('with_')
    for cte_expr in (with_exp.expressions if with_exp else []):
        cte_name = cte_expr.alias
        inner_select = cte_expr.this   # full parsed SELECT AST, no truncation

        inner_from_exp = (inner_select.args.get('from_') if inner_select else None)
        cte_primary_src_idx = None
        if inner_from_exp and isinstance(inner_from_exp.this, sqlglot.exp.Table):
            t = inner_from_exp.this
            cte_primary_src_idx = _add_table(t.name, t.alias or t.name)

        if inner_select:
            _process_from_joins(inner_select, cte_primary_src_idx)

        cte_idx = _add_table(cte_name, cte_name)
        if cte_primary_src_idx is not None:
            _add_link(nodes[cte_primary_src_idx]['id'], nodes[cte_idx]['id'], 'CTE')

    # ── Step 2: Process the main query's FROM + JOINs ───────────────────
    from_exp = parsed.args.get('from_')
    main_from_idx = None
    if from_exp and isinstance(from_exp.this, sqlglot.exp.Table):
        t = from_exp.this
        main_from_idx = _add_table(t.name, t.alias or t.name)

    _process_from_joins(parsed, main_from_idx)

    # ── Step 3: Add nodes for subqueries in WHERE / HAVING ───────────────
    def _process_subqueries(clause_node):
        if clause_node is None:
            return
        for subq in clause_node.find_all(sqlglot.exp.Subquery):
            inner = subq.this
            if inner is None:
                continue
            inner_from_exp = inner.args.get('from_')
            if not (inner_from_exp and isinstance(inner_from_exp.this, sqlglot.exp.Table)):
                continue
            src_name = inner_from_exp.this.name
            src_key = src_name.lower()
            if src_key not in label_to_idx:
                continue
            src_node_id = nodes[label_to_idx[src_key]]['id']
            subq_sql = inner.sql()[:100]
            subq_idx = len(nodes)
            nodes.append({
                'id': f't{subq_idx}',
                'label': 'Subquery',
                'alias': inner_from_exp.this.alias or src_name,
                'isCTE': False,
                'isSubquery': True,
                'subquerySQL': subq_sql,
                'cteTables': [src_name],
            })
            _add_link(src_node_id, f't{subq_idx}', 'SUBQUERY')

    _process_subqueries(parsed.args.get('where'))
    _process_subqueries(parsed.args.get('having'))

    # ── Step 4: RESULT node when main SELECT consumes a CTE ──────────────
    if main_from_idx is not None and nodes[main_from_idx].get('isCTE'):
        wins = _extract_windows(parsed)
        parts = []
        if wins:
            func_names = list(dict.fromkeys(w['func'] for w in wins))
            parts.append('WINDOW: ' + ', '.join(func_names))
        if parsed.args.get('where'):
            parts.append('WHERE filter')
        if parsed.args.get('order'):
            parts.append('ORDER BY')
        detail = ' · '.join(parts) if parts else 'Final output'
        result_idx = len(nodes)
        nodes.append({
            'id': f't{result_idx}',
            'label': 'Result',
            'alias': detail,
            'isCTE': False,
            'isResult': True,
            'cteTables': [],
        })
        _add_link(nodes[main_from_idx]['id'], f't{result_idx}', 'SELECT')

    return {
        "graph": {"nodes": nodes, "links": links},
        "tables": [n['label'] for n in nodes if not n.get('isCTE') and not n.get('isSubquery') and not n.get('isResult')],
        "stages": _extract_stages(parsed),
        "aggs": _extract_aggs(parsed),
        "ctes": ctes_data,
        "windows": _extract_windows(parsed),
        "performance": _analyze_performance(parsed),
        "inferred_columns": _infer_table_columns(parsed),
    }


# ── Practice / SQL Lab ─────────────────────────────────────────────────

_CH1_SCHEMA = """
DROP TABLE IF EXISTS employees;
CREATE TABLE employees (
    employee_id  INTEGER PRIMARY KEY,
    first_name   TEXT NOT NULL,
    last_name    TEXT NOT NULL,
    department   TEXT NOT NULL,
    job_title    TEXT NOT NULL,
    salary       REAL NOT NULL,
    hire_date    TEXT NOT NULL,
    city         TEXT NOT NULL,
    email        TEXT,
    manager_id   INTEGER
);
INSERT INTO employees VALUES
 (1,  'Alice',  'Johnson',   'Engineering', 'Senior Engineer',    92000, '2019-03-15', 'New York',      'alice.j@company.com',  NULL),
 (2,  'Bob',    'Smith',     'Engineering', 'Junior Engineer',    58000, '2022-06-01', 'Chicago',       'bob.s@company.com',    1),
 (3,  'Carol',  'Williams',  'Marketing',   'Marketing Manager',  85000, '2018-11-20', 'New York',      'carol.w@company.com',  NULL),
 (4,  'David',  'Brown',     'Marketing',   'Marketing Analyst',  62000, '2021-02-10', 'Austin',        'david.b@company.com',  3),
 (5,  'Eve',    'Davis',     'HR',          'HR Manager',         78000, '2017-07-08', 'Chicago',       'eve.d@company.com',    NULL),
 (6,  'Frank',  'Miller',    'Engineering', 'Tech Lead',         110000, '2016-04-22', 'San Francisco', 'frank.m@company.com',  NULL),
 (7,  'Grace',  'Wilson',    'HR',          'HR Specialist',      54000, '2023-01-15', 'New York',      NULL,                   5),
 (8,  'Henry',  'Moore',     'Finance',     'Finance Manager',    95000, '2015-09-30', 'Chicago',       'henry.m@company.com',  NULL),
 (9,  'Iris',   'Taylor',    'Finance',     'Accountant',         67000, '2020-08-14', 'Austin',        'iris.t@company.com',   8),
 (10, 'Jack',   'Anderson',  'Engineering', 'Engineer',           75000, '2020-11-03', 'San Francisco', 'jack.a@company.com',   6),
 (11, 'Karen',  'Thomas',    'Marketing',   'Content Writer',     48000, '2023-03-20', 'Remote',        NULL,                   3),
 (12, 'Leo',    'Jackson',   'Engineering', 'Senior Engineer',    88000, '2018-05-17', 'New York',      'leo.j@company.com',    6),
 (13, 'Mia',    'White',     'Finance',     'Financial Analyst',  71000, '2021-09-05', 'Chicago',       'mia.w@company.com',    8),
 (14, 'Noah',   'Harris',    'HR',          'Recruiter',          52000, '2022-12-01', 'Remote',        'noah.h@company.com',   5),
 (15, 'Olivia', 'Martin',    'Engineering', 'Junior Engineer',    61000, '2022-04-18', 'Austin',        'olivia.m@company.com', 1),
 (16, 'Paul',   'Garcia',    'Marketing',   'SEO Specialist',     55000, '2021-07-22', 'San Francisco', 'paul.g@company.com',   3),
 (17, 'Quinn',  'Martinez',  'Engineering', 'Engineer',           79000, '2019-10-09', 'Chicago',       'quinn.m@company.com',  6),
 (18, 'Rachel', 'Robinson',  'Finance',     'Accountant',         69000, '2020-03-25', 'New York',      'rachel.r@company.com', 8),
 (19, 'Sam',    'Clark',     'HR',          'HR Specialist',      56000, '2021-11-30', 'San Francisco', 'sam.c@company.com',    5),
 (20, 'Tina',   'Rodriguez', 'Engineering', 'Tech Lead',         105000, '2017-02-14', 'New York',      'tina.r@company.com',   NULL);
"""

CHAPTERS = [
    {
        "id": "chapter_1",
        "title": "Chapter 1: SQL Foundations",
        "goal": "Build confidence in basic SQL query writing before moving to grouping, joins, and interview-style problem solving.",
        "focus_tips": [
            "Write only the columns that are needed. Avoid SELECT * unless it is explicitly useful.",
            "Be careful with NULL checks — use IS NULL and IS NOT NULL, never = NULL.",
            "Read the requirement twice before writing the query.",
            "Accuracy matters more than speed in Chapter 1.",
            "Do not jump to JOINs yet. This chapter is about building strong single-table foundations.",
        ],
        "schema": _CH1_SCHEMA,
        "schema_info": {
            "tables": ["employees"],
            "columns": ["employee_id", "first_name", "last_name", "department",
                        "job_title", "salary", "hire_date", "city", "email", "manager_id"],
            "note": "20 rows — departments: Engineering, Marketing, HR, Finance. Cities: New York, Chicago, Austin, San Francisco, Remote.",
        },
        "levels": [
            {
                "id": "1_1", "number": 1,
                "title": "Basic Query Structure",
                "focus": "SELECT, required columns, aliases",
                "target": "3 questions",
                "exercises": [
                    {
                        "id": "1_1_1",
                        "title": "Select specific columns",
                        "description": "Write a query to retrieve the **first_name**, **last_name**, and **department** of every employee in the company. Your result should have exactly three columns and return all 20 rows — one per employee.",
                        "hint": "Use SELECT with exactly three column names separated by commas, then FROM employees.",
                        "reference_sql": "SELECT first_name, last_name, department FROM employees",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "department"],
                            "rows": [["Alice", "Johnson", "Engineering"], ["Bob", "Smith", "Engineering"], ["Carol", "Williams", "Marketing"]],
                            "note": "3 of 20 rows shown",
                        },
                    },
                    {
                        "id": "1_1_2",
                        "title": "Column alias",
                        "description": "Show each employee's **first_name** and **salary**, but rename the `salary` column as `monthly_salary` in your output. The column header in the result must be `monthly_salary`, not `salary`.",
                        "hint": "Use the AS keyword after the column name: salary AS monthly_salary.",
                        "reference_sql": "SELECT first_name, salary AS monthly_salary FROM employees",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "monthly_salary"],
                            "rows": [["Alice", 92000.0], ["Bob", 58000.0], ["Carol", 85000.0]],
                            "note": "3 of 20 rows shown",
                        },
                    },
                    {
                        "id": "1_1_3",
                        "title": "Multiple aliases",
                        "description": "Display **job_title** and **city** for every employee, but rename them in the output: `job_title` should appear as `role`, and `city` should appear as `location`. Return all 20 employees.",
                        "hint": "Apply AS to each column independently: job_title AS role, city AS location.",
                        "reference_sql": "SELECT job_title AS role, city AS location FROM employees",
                        "ordered": False,
                        "example": {
                            "columns": ["role", "location"],
                            "rows": [["Senior Engineer", "New York"], ["Junior Engineer", "Chicago"], ["Marketing Manager", "New York"]],
                            "note": "3 of 20 rows shown",
                        },
                    },
                ],
            },
            {
                "id": "1_2", "number": 2,
                "title": "Unique Values and Filtering",
                "focus": "DISTINCT and simple WHERE",
                "target": "3 questions",
                "exercises": [
                    {
                        "id": "1_2_1",
                        "title": "Unique departments",
                        "description": "List all **unique department names** in the company. The table has 20 employees across 4 departments, but each department name should appear only once in your result.",
                        "hint": "DISTINCT eliminates duplicate values — place it right after SELECT.",
                        "reference_sql": "SELECT DISTINCT department FROM employees",
                        "ordered": False,
                        "example": {
                            "columns": ["department"],
                            "rows": [["Engineering"], ["Marketing"], ["HR"], ["Finance"]],
                            "note": "All 4 rows (exact order may differ)",
                        },
                    },
                    {
                        "id": "1_2_2",
                        "title": "Filter by department",
                        "description": "Find all employees who work in the **Engineering** department. Return their `first_name`, `last_name`, and `department`. There are 8 Engineering employees in the table.",
                        "hint": "WHERE department = 'Engineering' — string values need single quotes.",
                        "reference_sql": "SELECT first_name, last_name, department FROM employees WHERE department = 'Engineering'",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "department"],
                            "rows": [["Alice", "Johnson", "Engineering"], ["Bob", "Smith", "Engineering"], ["Frank", "Miller", "Engineering"]],
                            "note": "3 of 8 rows shown",
                        },
                    },
                    {
                        "id": "1_2_3",
                        "title": "Filter by salary",
                        "description": "Find all employees whose annual salary is **strictly greater than 75,000**. Return `first_name`, `last_name`, and `salary`. Note: employees earning exactly 75,000 should NOT be included.",
                        "hint": "Use the > operator in WHERE — it excludes the boundary value itself.",
                        "reference_sql": "SELECT first_name, last_name, salary FROM employees WHERE salary > 75000",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "salary"],
                            "rows": [["Alice", "Johnson", 92000.0], ["Carol", "Williams", 85000.0], ["Frank", "Miller", 110000.0]],
                            "note": "3 of 7 rows shown",
                        },
                    },
                ],
            },
            {
                "id": "1_3", "number": 3,
                "title": "Advanced Filtering",
                "focus": "AND / OR / IN / BETWEEN / LIKE",
                "target": "4 questions",
                "exercises": [
                    {
                        "id": "1_3_1",
                        "title": "Filter with IN",
                        "description": "Find all employees who work in either the **Engineering** or **HR** department. Return `first_name`, `last_name`, and `department`. Do not use two separate OR conditions — use the `IN` operator instead.",
                        "hint": "IN ('val1', 'val2') checks if a column matches any value in the list.",
                        "reference_sql": "SELECT first_name, last_name, department FROM employees WHERE department IN ('Engineering', 'HR')",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "department"],
                            "rows": [["Alice", "Johnson", "Engineering"], ["Bob", "Smith", "Engineering"], ["Eve", "Davis", "HR"]],
                            "note": "3 of 12 rows shown",
                        },
                    },
                    {
                        "id": "1_3_2",
                        "title": "Filter with BETWEEN",
                        "description": "List employees with a salary **between 60,000 and 85,000** — both endpoints inclusive. Return `first_name`, `last_name`, and `salary`. Employees earning exactly 60,000 or exactly 85,000 should be included.",
                        "hint": "BETWEEN a AND b is inclusive: it matches values >= a AND <= b.",
                        "reference_sql": "SELECT first_name, last_name, salary FROM employees WHERE salary BETWEEN 60000 AND 85000",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "salary"],
                            "rows": [["Carol", "Williams", 85000.0], ["David", "Brown", 62000.0], ["Eve", "Davis", 78000.0]],
                            "note": "3 of 9 rows shown",
                        },
                    },
                    {
                        "id": "1_3_3",
                        "title": "Filter with LIKE",
                        "description": "Find all employees whose **first name begins with the letter 'A'**. Return `first_name` and `last_name`. Only one employee in the table qualifies.",
                        "hint": "LIKE 'A%' — the % wildcard matches zero or more of any character after A.",
                        "reference_sql": "SELECT first_name, last_name FROM employees WHERE first_name LIKE 'A%'",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name"],
                            "rows": [["Alice", "Johnson"]],
                            "note": "1 row total",
                        },
                    },
                    {
                        "id": "1_3_4",
                        "title": "Combine AND",
                        "description": "List employees who are **both** in the **Finance** department **and** earn more than **70,000**. Return `first_name`, `last_name`, `department`, and `salary`. Both conditions must be true at the same time.",
                        "hint": "AND requires all conditions to pass — if either is false, the row is excluded.",
                        "reference_sql": "SELECT first_name, last_name, department, salary FROM employees WHERE department = 'Finance' AND salary > 70000",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "department", "salary"],
                            "rows": [["Henry", "Moore", "Finance", 95000.0], ["Mia", "White", "Finance", 71000.0]],
                            "note": "2 rows total",
                        },
                    },
                ],
            },
            {
                "id": "1_4", "number": 4,
                "title": "NULL Handling",
                "focus": "IS NULL / IS NOT NULL",
                "target": "3 questions",
                "exercises": [
                    {
                        "id": "1_4_1",
                        "title": "Find rows with no manager",
                        "description": "Find all employees who **do not report to any manager** — their `manager_id` column is NULL. These are the top-level employees in the hierarchy. Return `first_name` and `last_name`. There are 6 such employees.",
                        "hint": "Never compare with = NULL — SQL always returns false for that. Use IS NULL instead.",
                        "reference_sql": "SELECT first_name, last_name FROM employees WHERE manager_id IS NULL",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name"],
                            "rows": [["Alice", "Johnson"], ["Carol", "Williams"], ["Eve", "Davis"]],
                            "note": "3 of 6 rows shown",
                        },
                    },
                    {
                        "id": "1_4_2",
                        "title": "Find rows with a manager",
                        "description": "List all employees who **have a manager assigned** — their `manager_id` is not NULL. Return `first_name`, `last_name`, and `manager_id`. The `manager_id` is the `employee_id` of their direct manager.",
                        "hint": "IS NOT NULL checks that a column has a value (any value other than NULL).",
                        "reference_sql": "SELECT first_name, last_name, manager_id FROM employees WHERE manager_id IS NOT NULL",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "manager_id"],
                            "rows": [["Bob", "Smith", 1], ["David", "Brown", 3], ["Grace", "Wilson", 5]],
                            "note": "3 of 14 rows shown",
                        },
                    },
                    {
                        "id": "1_4_3",
                        "title": "Find missing email",
                        "description": "Find employees whose **email address has not been recorded** — the `email` column is NULL for them. Return `first_name` and `last_name`. Two employees are missing an email in this dataset.",
                        "hint": "NULL means 'no value stored' — it is not an empty string. Use IS NULL to detect it.",
                        "reference_sql": "SELECT first_name, last_name FROM employees WHERE email IS NULL",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name"],
                            "rows": [["Grace", "Wilson"], ["Karen", "Thomas"]],
                            "note": "2 rows total",
                        },
                    },
                ],
            },
            {
                "id": "1_5", "number": 5,
                "title": "Sorting and Limiting",
                "focus": "ORDER BY and LIMIT",
                "target": "3 questions",
                "exercises": [
                    {
                        "id": "1_5_1",
                        "title": "Sort descending",
                        "description": "List **all 20 employees** sorted by their `salary` from **highest to lowest**. Return `first_name`, `last_name`, and `salary`. The row order matters — the highest earner must appear first.",
                        "hint": "ORDER BY salary DESC — without DESC, the default is ascending (lowest first).",
                        "reference_sql": "SELECT first_name, last_name, salary FROM employees ORDER BY salary DESC",
                        "ordered": True,
                        "example": {
                            "columns": ["first_name", "last_name", "salary"],
                            "rows": [["Frank", "Miller", 110000.0], ["Tina", "Rodriguez", 105000.0], ["Henry", "Moore", 95000.0]],
                            "note": "Top 3 of 20 rows shown",
                        },
                    },
                    {
                        "id": "1_5_2",
                        "title": "Top N rows",
                        "description": "Show only the **5 highest-paid employees** in the company. Return `first_name`, `last_name`, and `salary`, ordered from highest to lowest salary. Your result must have exactly 5 rows.",
                        "hint": "Add LIMIT 5 at the end of your query — it cuts the result to the first N rows after sorting.",
                        "reference_sql": "SELECT first_name, last_name, salary FROM employees ORDER BY salary DESC LIMIT 5",
                        "ordered": True,
                        "example": {
                            "columns": ["first_name", "last_name", "salary"],
                            "rows": [["Frank", "Miller", 110000.0], ["Tina", "Rodriguez", 105000.0], ["Henry", "Moore", 95000.0], ["Alice", "Johnson", 92000.0], ["Leo", "Jackson", 88000.0]],
                            "note": "All 5 rows (exact order required)",
                        },
                    },
                    {
                        "id": "1_5_3",
                        "title": "Most recent hires",
                        "description": "Find the **3 most recently hired employees**. Return `first_name`, `last_name`, and `hire_date`. Dates are stored as text in `YYYY-MM-DD` format, so alphabetical order equals chronological order. The newest hire must appear first.",
                        "hint": "ORDER BY hire_date DESC picks the latest dates first — YYYY-MM-DD strings sort correctly as text.",
                        "reference_sql": "SELECT first_name, last_name, hire_date FROM employees ORDER BY hire_date DESC LIMIT 3",
                        "ordered": True,
                        "example": {
                            "columns": ["first_name", "last_name", "hire_date"],
                            "rows": [["Karen", "Thomas", "2023-03-20"], ["Grace", "Wilson", "2023-01-15"], ["Noah", "Harris", "2022-12-01"]],
                            "note": "All 3 rows (exact order required)",
                        },
                    },
                ],
            },
            {
                "id": "1_6", "number": 6,
                "title": "Mixed Single-Table Practice",
                "focus": "Combine Chapter 1 concepts in one query",
                "target": "4 questions",
                "exercises": [
                    {
                        "id": "1_6_1",
                        "title": "Filter + sort + limit",
                        "description": "Find the **top 3 highest-paid employees in Engineering**. Return `first_name`, `last_name`, and `salary`. You need to filter by department, sort by salary descending, and then limit to 3 rows — all in a single query.",
                        "hint": "Chain WHERE → ORDER BY → LIMIT in that order. SQL processes them top-to-bottom.",
                        "reference_sql": "SELECT first_name, last_name, salary FROM employees WHERE department = 'Engineering' ORDER BY salary DESC LIMIT 3",
                        "ordered": True,
                        "example": {
                            "columns": ["first_name", "last_name", "salary"],
                            "rows": [["Frank", "Miller", 110000.0], ["Tina", "Rodriguez", 105000.0], ["Alice", "Johnson", 92000.0]],
                            "note": "All 3 rows (exact order required)",
                        },
                    },
                    {
                        "id": "1_6_2",
                        "title": "AND + sort",
                        "description": "List all employees who are **based in New York** AND earn **more than 70,000**. Sort the results by salary **descending**. Return `first_name`, `last_name`, `city`, and `salary`. There are 4 qualifying employees.",
                        "hint": "Combine two WHERE conditions with AND, then add ORDER BY salary DESC at the end.",
                        "reference_sql": "SELECT first_name, last_name, city, salary FROM employees WHERE city = 'New York' AND salary > 70000 ORDER BY salary DESC",
                        "ordered": True,
                        "example": {
                            "columns": ["first_name", "last_name", "city", "salary"],
                            "rows": [["Tina", "Rodriguez", "New York", 105000.0], ["Alice", "Johnson", "New York", 92000.0], ["Leo", "Jackson", "New York", 88000.0], ["Carol", "Williams", "New York", 85000.0]],
                            "note": "All 4 rows (exact order required)",
                        },
                    },
                    {
                        "id": "1_6_3",
                        "title": "LIKE + filter",
                        "description": "Find all employees whose `job_title` contains the word **'Manager'** anywhere in it — at the start, middle, or end. Return `first_name`, `last_name`, and `job_title`. Three employees qualify.",
                        "hint": "Use LIKE '%Manager%' — both % wildcards match any text on either side of 'Manager'.",
                        "reference_sql": "SELECT first_name, last_name, job_title FROM employees WHERE job_title LIKE '%Manager%'",
                        "ordered": False,
                        "example": {
                            "columns": ["first_name", "last_name", "job_title"],
                            "rows": [["Carol", "Williams", "Marketing Manager"], ["Eve", "Davis", "HR Manager"], ["Henry", "Moore", "Finance Manager"]],
                            "note": "All 3 rows",
                        },
                    },
                    {
                        "id": "1_6_4",
                        "title": "DISTINCT + WHERE",
                        "description": "List all **unique cities** that have at least one employee earning **more than 80,000**. Each city should appear only once even if multiple employees there qualify. Return only the `city` column.",
                        "hint": "Filter with WHERE salary > 80000 first, then use DISTINCT on city to collapse duplicates.",
                        "reference_sql": "SELECT DISTINCT city FROM employees WHERE salary > 80000",
                        "ordered": False,
                        "example": {
                            "columns": ["city"],
                            "rows": [["New York"], ["San Francisco"], ["Chicago"]],
                            "note": "All 3 rows (order may differ)",
                        },
                    },
                ],
            },
        ],
    },
]

# Flat exercise lookup: id → (exercise_dict, chapter_schema)
_EXERCISE_INDEX: dict = {}
for _ch in CHAPTERS:
    for _lv in _ch["levels"]:
        for _ex in _lv["exercises"]:
            _EXERCISE_INDEX[_ex["id"]] = (_ex, _ch["schema"])


def _run_on_schema(schema_sql: str, user_sql: str):
    """Execute user_sql on an in-memory DB seeded with schema_sql. Returns (cols, rows) or raises."""
    conn = sqlite3.connect(":memory:")
    try:
        conn.executescript(schema_sql)
        cur = conn.execute(user_sql)
        cols = [d[0] for d in cur.description] if cur.description else []
        rows = cur.fetchall()
        return cols, rows
    finally:
        conn.close()


def _check_result(user_cols, user_rows, ref_cols, ref_rows, ordered: bool):
    """Compare result sets. Returns (correct: bool, message: str)."""
    from collections import Counter

    u_lower = [c.lower() for c in user_cols]
    r_lower = [c.lower() for c in ref_cols]

    if sorted(u_lower) != sorted(r_lower):
        return False, (
            f"Column mismatch. Expected: {ref_cols}. "
            f"Got: {user_cols}."
        )

    # Reorder user rows to match reference column order
    col_map = [u_lower.index(c) for c in r_lower]

    def norm(row):
        reordered = tuple(row[i] for i in col_map)
        return tuple('' if v is None else str(v) for v in reordered)

    u_norm = [norm(r) for r in user_rows]
    r_norm = [norm(r) for r in ref_rows]

    if ordered:
        if u_norm == r_norm:
            return True, f"Correct! {len(r_norm)} row(s) in the right order."
        if Counter(u_norm) == Counter(r_norm):
            return False, "The rows are right but the order is wrong. Check your ORDER BY."
        return False, f"Not quite. Expected {len(r_norm)} row(s), got {len(u_norm)}."
    else:
        if Counter(u_norm) == Counter(r_norm):
            return True, f"Correct! {len(r_norm)} row(s) matched."
        missing = len(r_norm) - len(u_norm)
        if missing > 0:
            return False, f"Too few rows — got {len(u_norm)}, expected {len(r_norm)}."
        if missing < 0:
            return False, f"Too many rows — got {len(u_norm)}, expected {len(r_norm)}."
        return False, "Row count matches but some values are wrong."


@app.get("/api/practice/chapters")
def get_chapters():
    """Return chapter metadata without reference SQL."""
    result = []
    for ch in CHAPTERS:
        result.append({
            "id": ch["id"],
            "title": ch["title"],
            "goal": ch["goal"],
            "focus_tips": ch["focus_tips"],
            "schema_info": ch["schema_info"],
            "levels": [
                {
                    "id": lv["id"],
                    "number": lv["number"],
                    "title": lv["title"],
                    "focus": lv["focus"],
                    "target": lv["target"],
                    "exercises": [
                        {
                            "id": ex["id"],
                            "title": ex["title"],
                            "description": ex["description"],
                            "hint": ex["hint"],
                            "ordered": ex["ordered"],
                            "example": ex.get("example"),
                        }
                        for ex in lv["exercises"]
                    ],
                }
                for lv in ch["levels"]
            ],
        })
    return result


@app.post("/api/practice/check")
def practice_check(exercise_id: str = Form(...), user_sql: str = Form(...)):
    if exercise_id not in _EXERCISE_INDEX:
        raise HTTPException(status_code=404, detail="Exercise not found")

    ex, schema = _EXERCISE_INDEX[exercise_id]

    # Validate user SQL (basic safety)
    sql_low = user_sql.strip().lower()
    if not sql_low.startswith("select"):
        return {"correct": False, "message": "Only SELECT queries are allowed here.", "error": True}

    try:
        u_cols, u_rows = _run_on_schema(schema, user_sql)
    except sqlite3.Error as e:
        return {"correct": False, "message": f"SQL error: {e}", "error": True}

    r_cols, r_rows = _run_on_schema(schema, ex["reference_sql"])

    correct, message = _check_result(u_cols, u_rows, r_cols, r_rows, ex["ordered"])

    def preview(cols, rows):
        return {
            "columns": cols,
            "rows": [list(r) for r in rows[:8]],
            "total": len(rows),
        }

    return {
        "correct": correct,
        "message": message,
        "error": False,
        "user_result": preview(u_cols, u_rows),
        "expected_result": preview(r_cols, r_rows) if not correct else None,
    }


FORBIDDEN = ['insert', 'update', 'delete', 'drop', 'alter', 'attach', 'detach', 'vacuum']


def strip_sql(sql: str) -> str:
    """Remove trailing semicolon — valid in SQL editors but breaks SQLite drivers."""
    return sql.strip().rstrip(';').strip()


def validate_sql(sql: str) -> None:
    clean = strip_sql(sql)
    low = clean.lower()
    for kw in FORBIDDEN:
        if re.search(rf'\b{kw}\b', low):
            raise HTTPException(status_code=400, detail=f"Forbidden keyword: {kw}")
    if ';' in clean:
        raise HTTPException(status_code=400, detail="Multiple statements are not allowed")


def run_query_with_timeout(db_path: Path, sql: str, timeout: int = 5):
    def worker():
        conn = sqlite3.connect(db_path)
        cur = conn.cursor()
        cur.execute(sql)
        cols = [d[0] for d in cur.description] if cur.description else []
        rows = cur.fetchmany(1000)
        conn.close()
        return {'columns': cols, 'rows': rows}

    fut = executor.submit(worker)
    try:
        return fut.result(timeout=timeout)
    except TimeoutError:
        fut.cancel()
        raise HTTPException(status_code=504, detail="Query timed out")


def _infer_table_columns(parsed) -> dict:
    """
    Walk the full AST and collect, per table, all column names that appear with
    that table's alias (or name) as a qualifier.  CTE output columns are taken
    from the CTE's own SELECT expressions.

    Returns {canonical_name_lower: [col_name, ...]} (lists are sorted).
    """
    # ── 1. Build qualifier → canonical-name map from FROM / JOIN / CTE bodies ──
    alias_map: dict[str, str] = {}

    def _register(tbl_node):
        name = tbl_node.name or ''
        alias = tbl_node.alias or name
        if name:
            alias_map[alias.lower()] = name.lower()
            alias_map[name.lower()] = name.lower()

    try:
        from_exp = parsed.args.get('from_')
        if from_exp:
            for t in from_exp.find_all(sqlglot.exp.Table):
                if t.name:
                    _register(t)

        for j in parsed.args.get('joins') or []:
            if j.this and getattr(j.this, 'name', None):
                _register(j.this)

        with_exp = parsed.args.get('with_')
        for cte_expr in (with_exp.expressions if with_exp else []):
            inner = cte_expr.this
            if not inner:
                continue
            inner_from = inner.args.get('from_')
            if inner_from:
                for t in inner_from.find_all(sqlglot.exp.Table):
                    if t.name:
                        _register(t)
            for j in inner.args.get('joins') or []:
                if j.this and getattr(j.this, 'name', None):
                    _register(j.this)
    except Exception:
        pass

    # ── 2. Collect qualified column refs across the entire AST ──────────────
    table_cols: dict[str, set] = {}
    try:
        for col_ref in parsed.find_all(sqlglot.exp.Column):
            tbl_q = col_ref.table
            if tbl_q:
                canonical = alias_map.get(tbl_q.lower(), tbl_q.lower())
                table_cols.setdefault(canonical, set()).add(col_ref.name)
    except Exception:
        pass

    # ── 3. For each CTE add its output column names (aliases / SELECT exprs) ─
    try:
        with_exp = parsed.args.get('with_')
        for cte_expr in (with_exp.expressions if with_exp else []):
            cte_name = (cte_expr.alias or '').lower()
            if not cte_name:
                continue
            inner = cte_expr.this
            if not inner:
                continue
            for expr in (inner.args.get('expressions') or []):
                alias = getattr(expr, 'alias', '') or ''
                if alias:
                    table_cols.setdefault(cte_name, set()).add(alias)
                elif isinstance(expr, sqlglot.exp.Column):
                    table_cols.setdefault(cte_name, set()).add(expr.name)
    except Exception:
        pass

    return {k: sorted(v) for k, v in table_cols.items()}


def _simulate_result(sql: str) -> dict:
    """Parse SQL with sqlglot and return a one-row placeholder table with the output column names."""
    try:
        parsed = sqlglot.parse_one(sql)
        if parsed is None:
            return {'columns': [], 'rows': [], 'is_simulated': True}
        cols = []
        for i, expr in enumerate(parsed.args.get('expressions') or []):
            alias = getattr(expr, 'alias', '') or ''
            if alias:
                cols.append(alias)
            elif isinstance(expr, sqlglot.exp.Column):
                cols.append(expr.name)
            elif isinstance(expr, sqlglot.exp.Star):
                cols.append('*')
            else:
                cols.append(f'col_{i + 1}')
        if not cols:
            return {'columns': [], 'rows': [], 'is_simulated': True}
        row = ['Example 1'] + [f'value_{i + 1}' for i in range(1, len(cols))]
        return {'columns': cols, 'rows': [row], 'is_simulated': True}
    except Exception:
        return {'columns': [], 'rows': [], 'is_simulated': True}


@app.post("/api/execute")
async def execute_sql(sql: str = Form(...), session_id: str = Form(...), explainMode: str = Form('query_plan')):
    sql = strip_sql(sql)
    validate_sql(sql)
    db_path = session_db_path(session_id)
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        if explainMode == 'query_plan':
            try:
                res = run_query_with_timeout(db_path, f"EXPLAIN QUERY PLAN {sql}")
            except Exception as plan_err:
                if 'no such table' in str(plan_err).lower():
                    return {'plan': [], 'sample': _simulate_result(sql)}
                raise
            plan = [{'detail': r[3] if len(r) > 3 else str(r)} for r in res['rows']]
            sample = {'columns': [], 'rows': []}
            try:
                # Don't append LIMIT if SQL already has one
                already_limited = bool(re.search(r'\blimit\b', sql, re.IGNORECASE))
                sample_sql = sql if already_limited else sql + " LIMIT 50"
                sample = run_query_with_timeout(db_path, sample_sql)
            except Exception:
                pass
            return {'plan': plan, 'sample': sample}
        else:
            res = run_query_with_timeout(db_path, sql)
            return {'result': res}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/complexity")
async def complexity(sql: str = Form(...)):
    s = sql.lower()
    joins = s.count(' join ')
    aggs = sum(s.count(k) for k in [' group by', 'count(', 'sum(', 'avg(', 'min(', 'max('])
    subs = s.count('(select')
    tables = max(1, s.count(' from '))
    score = joins * 1.0 + aggs * 0.8 + subs * 1.5 + tables * 0.3
    level = 'Low' if score < 2 else ('Medium' if score < 5 else 'High')
    return {'score': score, 'level': level, 'joins': joins, 'aggregations': aggs, 'subqueries': subs, 'tables': tables}


@app.post("/api/relations")
async def relations(session_id: str = Form(...)):
    db_path = session_db_path(session_id)
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="Session not found")
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
    tables = [r[0] for r in cur.fetchall()]
    rels = []
    for t in tables:
        cur.execute(f"PRAGMA table_info('{t}')")
        cols = [r[1] for r in cur.fetchall()]
        for c in cols:
            if c.endswith('_id'):
                for ot in tables:
                    if ot == t:
                        continue
                    cur.execute(f"PRAGMA table_info('{ot}')")
                    other_cols = [r[1] for r in cur.fetchall()]
                    if c in other_cols:
                        rels.append({'from_table': t, 'from_col': c, 'to_table': ot, 'to_col': c, 'confidence': 0.8})
    conn.close()
    return {'relations': rels}
