'use strict';

const express = require('express');
const multer  = require('multer');
const { Parser } = require('node-sql-parser');
const { DatabaseSync: Database } = require('node:sqlite');
const { parse: parseCsv } = require('csv-parse/sync');
const { v4: uuidv4 } = require('uuid');
const fs   = require('fs');
const path = require('path');

const app    = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage() });
const sqlParser = new Parser();

const SESSIONS_DIR = '/tmp/sessions';
function ensureSessionsDir() { fs.mkdirSync(SESSIONS_DIR, { recursive: true }); }
function dbPath(id) { return path.join(SESSIONS_DIR, `${id}.db`); }

// ── SQL AST helpers ──────────────────────────────────────────────────

function exprToSql(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  switch (node.type) {
    case 'column_ref':  return node.table ? `${node.table}.${node.column}` : String(node.column);
    case 'binary_expr': return `${exprToSql(node.left)} ${node.operator} ${exprToSql(node.right)}`;
    case 'unary_expr':  return `${node.operator}${exprToSql(node.expr || node.operand)}`;
    case 'aggr_func':   return `${node.name}(${node.args?.distinct ? 'DISTINCT ' : ''}${exprToSql(node.args?.expr)})`;
    case 'function': {
      const args = node.args?.value ? node.args.value.map(exprToSql).join(', ') : '';
      return `${node.name}(${args})`;
    }
    case 'number':   return String(node.value);
    case 'string':   return `'${node.value}'`;
    case 'bool':     return String(node.value);
    case 'null':     return 'NULL';
    case 'star':     return '*';
    case 'expr_list': return (node.value || []).map(exprToSql).join(', ');
    case 'interval': return `INTERVAL ${exprToSql(node.expr)} ${node.unit}`;
    case 'cast':     return `CAST(${exprToSql(node.expr)} AS ${node.target?.dataType})`;
    case 'case': {
      const whens = (node.args || []).map(w => `WHEN ${exprToSql(w.cond)} THEN ${exprToSql(w.result)}`).join(' ');
      const els = node.else ? ` ELSE ${exprToSql(node.else)}` : '';
      return `CASE ${exprToSql(node.expr || null)} ${whens}${els} END`;
    }
    case 'select': return '(subquery)';
    default: return node.value != null ? String(node.value) : '...';
  }
}

function walkExpr(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  ['left','right','expr','operand','condition','args','value','cond','result','else'].forEach(k => {
    if (node[k] && typeof node[k] === 'object') {
      Array.isArray(node[k]) ? node[k].forEach(n => walkExpr(n, visitor)) : walkExpr(node[k], visitor);
    }
  });
}

// ── Stage extraction ─────────────────────────────────────────────────

function extractStages(ast) {
  const stages = [];
  if (!ast) return stages;

  const froms = ast.from || [];
  const mainFrom = froms.find(f => !f.join);
  if (mainFrom) stages.push({ type: 'FROM', detail: mainFrom.as || mainFrom.table || '', order: 1 });

  froms.filter(f => f.join).forEach(j => {
    const tbl  = j.as || j.table || '';
    const onSql = j.on ? exprToSql(j.on) : '';
    stages.push({ type: j.join, detail: tbl + (onSql ? ` ON ${onSql}` : ''), order: 2 });
  });

  if (ast.where)   stages.push({ type: 'WHERE',    detail: exprToSql(ast.where),   order: 3 });
  if (ast.groupby) stages.push({ type: 'GROUP BY', detail: ast.groupby.map(exprToSql).join(', '), order: 4 });
  if (ast.having)  stages.push({ type: 'HAVING',   detail: exprToSql(ast.having),  order: 5 });

  const wins = extractWindows(ast);
  if (wins.length) {
    stages.push({ type: 'WINDOW', detail: [...new Set(wins.map(w => w.func))].join(', '), order: 5.5 });
  }

  if (ast.columns === '*') {
    stages.push({ type: 'SELECT', detail: '*', order: 6 });
  } else if (Array.isArray(ast.columns)) {
    const sel = ast.columns.map(c => c.as ? `${exprToSql(c.expr)} AS ${c.as}` : exprToSql(c.expr)).join(', ');
    stages.push({ type: 'SELECT', detail: sel, order: 6 });
  }

  if (ast.orderby) stages.push({ type: 'ORDER BY', detail: ast.orderby.map(o => `${exprToSql(o.expr)} ${o.type || ''}`).join(', '), order: 7 });
  if (ast.limit)   stages.push({ type: 'LIMIT',    detail: String(ast.limit.value?.[0]?.value ?? ''), order: 8 });

  return stages;
}

// ── Aggregate extraction ─────────────────────────────────────────────

const AGG_NAMES = new Set(['SUM','COUNT','AVG','MIN','MAX']);

function extractAggs(ast) {
  const aggs = [];
  if (!ast || !Array.isArray(ast.columns)) return aggs;
  ast.columns.forEach(col => {
    walkExpr(col.expr, node => {
      if (node.type === 'aggr_func' && AGG_NAMES.has(node.name?.toUpperCase())) {
        if (!node.over) {
          aggs.push({
            func:     node.name.toUpperCase(),
            distinct: node.args?.distinct === 'DISTINCT',
            args:     exprToSql(node.args?.expr) || '*',
            alias:    col.as || '',
          });
        }
      }
    });
  });
  return aggs;
}

// ── Window function extraction ───────────────────────────────────────

function extractWindows(ast) {
  const wins = [];
  if (!ast || !Array.isArray(ast.columns)) return wins;
  ast.columns.forEach(col => {
    walkExpr(col.expr, node => {
      if (node.over) {
        const pb = (node.over.partition_by || []).map(exprToSql);
        const ob = (node.over.order_by   || []).map(o => `${exprToSql(o.expr)} ${o.type || ''}`);
        wins.push({
          func:         (node.name || 'WINDOW_FUNC').toUpperCase(),
          args:         exprToSql(node.args?.value?.[0]),
          partition_by: pb,
          order_by:     ob,
          alias:        col.as || '',
        });
      }
    });
  });
  return wins;
}

// ── CTE extraction ───────────────────────────────────────────────────

function extractCtes(ast) {
  if (!ast?.with) return [];
  return ast.with.map(cte => {
    const inner = cte.stmt;
    const tables = (inner?.from || []).map(f => f.table).filter(Boolean);
    return {
      name:   cte.name,
      tables,
      query:  '',
      stages: inner ? extractStages(inner) : [],
    };
  });
}

// ── Performance analysis ─────────────────────────────────────────────

function analyzePerformance(ast, sql) {
  const findings = [];
  function add(op, level, weight, reason, concept, tip) {
    findings.push({ operation: op, level, weight, reason, concept, tip });
  }

  const froms = ast?.from || [];
  const joins = froms.filter(f => f.join);

  // Cross join / missing ON
  joins.filter(j => j.join === 'CROSS JOIN' || (!j.on && !j.using)).forEach(j => {
    add(`CROSS JOIN / missing ON (${j.table || '?'})`, 'critical', 99,
      'Produces every combination of rows — m × n before any filter.',
      'A CROSS JOIN creates a Cartesian product.',
      'Add an ON condition equating a foreign key to a primary key.');
  });

  // Subquery in WHERE (basic detection via stringified AST)
  if (ast?.where && JSON.stringify(ast.where).includes('"type":"select"')) {
    add('Correlated subquery in WHERE', 'critical', 95,
      'May re-execute the inner query once per outer row — O(n²) complexity.',
      'A correlated subquery references the outer query inside its body.',
      'Rewrite as a CTE + JOIN, or use EXISTS.');
  }

  // NOT IN with subquery
  function hasNotInSubquery(node) {
    if (!node) return false;
    if (node.type === 'binary_expr' && node.operator === 'NOT IN') {
      if (JSON.stringify(node.right).includes('"type":"select"')) return true;
    }
    return hasNotInSubquery(node.left) || hasNotInSubquery(node.right);
  }
  if (hasNotInSubquery(ast?.where)) {
    add('NOT IN with subquery', 'high', 70,
      'Forces full membership check; silently returns no rows if subquery contains NULL.',
      'NOT IN evaluates as UNKNOWN when subquery has any NULL.',
      'Replace with NOT EXISTS or LEFT JOIN … WHERE right_key IS NULL.');
  }

  // Leading wildcard LIKE
  function hasLeadingWildcard(node) {
    if (!node) return false;
    if (node.type === 'binary_expr' && node.operator === 'LIKE') {
      const val = node.right?.value;
      if (typeof val === 'string' && val.startsWith('%')) return true;
    }
    return hasLeadingWildcard(node?.left) || hasLeadingWildcard(node?.right);
  }
  if (hasLeadingWildcard(ast?.where)) {
    add("LIKE '%…' (leading wildcard)", 'high', 65,
      'Cannot use a B-tree index — every row must be scanned.',
      "B-tree indexes can't narrow the search range when pattern starts with %.",
      "For prefix search, rewrite as LIKE 'prefix%'.");
  }

  // Many-table join chain
  if (joins.length >= 3) {
    add(`${joins.length}-table JOIN chain`, 'high', 55,
      'Planner must search a rapidly growing space of join orderings.',
      `${joins.length + 1} tables = many possible join orderings.`,
      'Break the query into CTEs that pre-filter subsets of tables.');
  }

  // Window functions
  const wins = extractWindows(ast);
  if (wins.length) {
    const hasPart = wins.some(w => w.partition_by.length);
    const hasOrd  = wins.some(w => w.order_by.length);
    const lbl = [hasPart && 'PARTITION BY', hasOrd && 'ORDER BY'].filter(Boolean).join(' + ') || 'sort pass';
    add(`Window function (${lbl})`, 'medium', 45,
      'Each window requires sorting its partition — O(n log n).',
      'Window functions process rows in a window defined by PARTITION BY and ORDER BY.',
      'Add a composite index on (PARTITION BY cols, ORDER BY cols).');
  }

  // CTEs
  const cteCount = (ast?.with || []).length;
  if (cteCount >= 2) {
    add(`${cteCount} CTEs (intermediate materialisation)`, 'medium', 38,
      'Each CTE is materialised to a temporary set with no indexes.',
      'CTEs are pre-computed before the outer query runs.',
      'Push WHERE predicates inside each CTE to reduce materialised row count.');
  } else if (cteCount === 1) {
    add('CTE (intermediate materialisation)', 'low', 18,
      'CTE result is materialised before the outer query runs.',
      'A CTE is a named temporary result evaluated once.',
      'Include only the columns and rows the outer query needs.');
  }

  // ORDER BY without LIMIT
  if (ast?.orderby && !ast?.limit) {
    add('ORDER BY without LIMIT', 'medium', 32,
      'Sorts the entire result set even if caller only needs a few rows.',
      'ORDER BY triggers a full sort.',
      'Add LIMIT N if you only need the top results.');
  }

  // GROUP BY + HAVING
  if (ast?.groupby && ast?.having) {
    add('GROUP BY + HAVING (post-aggregation filter)', 'medium', 28,
      'All groups are aggregated first, then HAVING discards failing ones.',
      'HAVING filters already-computed groups.',
      'Move non-aggregate conditions from HAVING to WHERE.');
  }

  // SELECT DISTINCT
  if (ast?.distinct === 'DISTINCT') {
    add('SELECT DISTINCT (deduplication pass)', 'medium', 30,
      'Requires hashing or sorting the full result set to remove duplicates.',
      'DISTINCT forces the engine to compare every output row.',
      'Investigate why duplicates appear — a join fan-out is often the root cause.');
  }

  // SELECT *
  const isStar = ast?.columns === '*' || (Array.isArray(ast?.columns) && ast.columns.some(c => c.expr?.type === 'star'));
  if (isStar) {
    add('SELECT * (full column projection)', 'low', 14,
      'Fetches every column including ones the application never uses.',
      'SELECT * prevents covering-index optimisations.',
      'List only the columns your application actually needs.');
  }

  return findings.sort((a, b) => b.weight - a.weight);
}

// ── ERD graph builder ────────────────────────────────────────────────

function buildGraph(ast) {
  const nodes = [], links = [];
  const labelToIdx = {}, aliasToIdx = {};

  function addTable(name, alias, extra = {}) {
    const key = name.toLowerCase();
    if (labelToIdx[key] != null) {
      const idx = labelToIdx[key];
      if (alias && alias.toLowerCase() !== key) aliasToIdx[alias.toLowerCase()] = idx;
      return idx;
    }
    const idx = nodes.length;
    nodes.push({ id: `t${idx}`, label: name, alias: alias || name, isCTE: false, cteTables: [], ...extra });
    labelToIdx[key] = idx;
    if (alias && alias.toLowerCase() !== key) aliasToIdx[alias.toLowerCase()] = idx;
    return idx;
  }

  function addLink(src, tgt, label, on = '') {
    if (src !== tgt) links.push({ id: `e${links.length}`, source: src, target: tgt, label, on });
  }

  const ctes    = extractCtes(ast);
  const cteSet  = new Set(ctes.map(c => c.name.toLowerCase()));

  // Build CTE nodes
  ctes.forEach(cte => {
    const cteAst = (ast.with || []).find(w => w.name === cte.name)?.stmt;
    let primIdx = null;
    if (cteAst?.from) {
      const mf = cteAst.from.find(f => !f.join);
      if (mf?.table) primIdx = addTable(mf.table, mf.as || mf.table, { isCTE: cteSet.has(mf.table.toLowerCase()) });
      cteAst.from.filter(f => f.join).forEach(j => {
        if (!j.table) return;
        const jIdx = addTable(j.table, j.as || j.table, { isCTE: cteSet.has(j.table.toLowerCase()) });
        if (primIdx != null) addLink(nodes[primIdx].id, nodes[jIdx].id, j.join || 'JOIN', j.on ? exprToSql(j.on) : '');
      });
    }
    const cteIdx = addTable(cte.name, cte.name, { isCTE: true, cteTables: cte.tables });
    if (primIdx != null) addLink(nodes[primIdx].id, nodes[cteIdx].id, 'CTE');
  });

  // Main FROM + JOINs
  const froms = ast?.from || [];
  let mainIdx = null;
  const mf = froms.find(f => !f.join);
  if (mf?.table) mainIdx = addTable(mf.table, mf.as || mf.table, { isCTE: cteSet.has(mf.table.toLowerCase()), isRoot: true });

  froms.filter(f => f.join).forEach(j => {
    if (!j.table) return;
    const jIdx    = addTable(j.table, j.as || j.table, { isCTE: cteSet.has(j.table.toLowerCase()) });
    const parIdx  = mainIdx != null ? mainIdx : Math.max(0, jIdx - 1);
    addLink(nodes[parIdx].id, nodes[jIdx].id, j.join || 'JOIN', j.on ? exprToSql(j.on) : '');
  });

  // Result node when main FROM is a CTE
  if (mainIdx != null && nodes[mainIdx]?.isCTE) {
    const wins  = extractWindows(ast);
    const parts = [];
    if (wins.length) parts.push('WINDOW: ' + [...new Set(wins.map(w => w.func))].join(', '));
    if (ast.where)   parts.push('WHERE filter');
    if (ast.orderby) parts.push('ORDER BY');
    const ri = nodes.length;
    nodes.push({ id: `t${ri}`, label: 'Result', alias: parts.join(' · ') || 'Final output', isCTE: false, isResult: true, cteTables: [] });
    addLink(nodes[mainIdx].id, `t${ri}`, 'SELECT');
  }

  return { nodes, links };
}

// ── Practice data ────────────────────────────────────────────────────

const CH1_SCHEMA = `
DROP TABLE IF EXISTS employees;
CREATE TABLE employees (
  employee_id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  department TEXT NOT NULL, job_title TEXT NOT NULL, salary REAL NOT NULL,
  hire_date TEXT NOT NULL, city TEXT NOT NULL, email TEXT, manager_id INTEGER
);
INSERT INTO employees VALUES
(1,'Alice','Johnson','Engineering','Senior Engineer',92000,'2019-03-15','New York','alice.j@company.com',NULL),
(2,'Bob','Smith','Engineering','Junior Engineer',58000,'2022-06-01','Chicago','bob.s@company.com',1),
(3,'Carol','Williams','Marketing','Marketing Manager',85000,'2018-11-20','New York','carol.w@company.com',NULL),
(4,'David','Brown','Marketing','Marketing Analyst',62000,'2021-02-10','Austin','david.b@company.com',3),
(5,'Eve','Davis','HR','HR Manager',78000,'2017-07-08','Chicago','eve.d@company.com',NULL),
(6,'Frank','Miller','Engineering','Tech Lead',110000,'2016-04-22','San Francisco','frank.m@company.com',NULL),
(7,'Grace','Wilson','HR','HR Specialist',54000,'2023-01-15','New York',NULL,5),
(8,'Henry','Moore','Finance','Finance Manager',95000,'2015-09-30','Chicago','henry.m@company.com',NULL),
(9,'Iris','Taylor','Finance','Accountant',67000,'2020-08-14','Austin','iris.t@company.com',8),
(10,'Jack','Anderson','Engineering','Engineer',75000,'2020-11-03','San Francisco','jack.a@company.com',6),
(11,'Karen','Thomas','Marketing','Content Writer',48000,'2023-03-20','Remote',NULL,3),
(12,'Leo','Jackson','Engineering','Senior Engineer',88000,'2018-05-17','New York','leo.j@company.com',6),
(13,'Mia','White','Finance','Financial Analyst',71000,'2021-09-05','Chicago','mia.w@company.com',8),
(14,'Noah','Harris','HR','Recruiter',52000,'2022-12-01','Remote','noah.h@company.com',5),
(15,'Olivia','Martin','Engineering','Junior Engineer',61000,'2022-04-18','Austin','olivia.m@company.com',1),
(16,'Paul','Garcia','Marketing','SEO Specialist',55000,'2021-07-22','San Francisco','paul.g@company.com',3),
(17,'Quinn','Martinez','Engineering','Engineer',79000,'2019-10-09','Chicago','quinn.m@company.com',6),
(18,'Rachel','Robinson','Finance','Accountant',69000,'2020-03-25','New York','rachel.r@company.com',8),
(19,'Sam','Clark','HR','HR Specialist',56000,'2021-11-30','San Francisco','sam.c@company.com',5),
(20,'Tina','Rodriguez','Engineering','Tech Lead',105000,'2017-02-14','New York','tina.r@company.com',NULL);
`;

const CHAPTERS = [
  {
    id: 'chapter_1', title: 'Chapter 1: SQL Foundations',
    goal: 'Build confidence in basic SQL query writing before moving to grouping, joins, and interview-style problem solving.',
    focus_tips: [
      'Write only the columns that are needed. Avoid SELECT * unless explicitly useful.',
      'Be careful with NULL checks — use IS NULL and IS NOT NULL, never = NULL.',
      'Read the requirement twice before writing the query.',
      'Accuracy matters more than speed in Chapter 1.',
      'Do not jump to JOINs yet. This chapter is about building strong single-table foundations.',
    ],
    schema: CH1_SCHEMA,
    schema_info: {
      tables: ['employees'],
      columns: ['employee_id','first_name','last_name','department','job_title','salary','hire_date','city','email','manager_id'],
      note: '20 rows — departments: Engineering, Marketing, HR, Finance.',
    },
    levels: [
      { id:'1_1', number:1, title:'Basic Query Structure', focus:'SELECT, required columns, aliases', target:'3 questions',
        exercises:[
          { id:'1_1_1', title:'Select specific columns', description:'Write a query to retrieve the **first_name**, **last_name**, and **department** of every employee. Return all 20 rows.', hint:'Use SELECT with exactly three column names, then FROM employees.', reference_sql:'SELECT first_name, last_name, department FROM employees', ordered:false, example:{columns:['first_name','last_name','department'],rows:[['Alice','Johnson','Engineering'],['Bob','Smith','Engineering'],['Carol','Williams','Marketing']],note:'3 of 20 rows shown'}},
          { id:'1_1_2', title:'Column alias', description:"Show each employee's **first_name** and **salary**, but rename `salary` as `monthly_salary`.", hint:'Use the AS keyword: salary AS monthly_salary.', reference_sql:'SELECT first_name, salary AS monthly_salary FROM employees', ordered:false, example:{columns:['first_name','monthly_salary'],rows:[['Alice',92000.0],['Bob',58000.0]],note:'2 of 20 rows shown'}},
          { id:'1_1_3', title:'Multiple aliases', description:'Display **job_title** and **city**, renamed as `role` and `location`.', hint:'Apply AS to each column: job_title AS role, city AS location.', reference_sql:'SELECT job_title AS role, city AS location FROM employees', ordered:false, example:{columns:['role','location'],rows:[['Senior Engineer','New York'],['Junior Engineer','Chicago']],note:'2 of 20 rows shown'}},
        ],
      },
      { id:'1_2', number:2, title:'Unique Values and Filtering', focus:'DISTINCT and simple WHERE', target:'3 questions',
        exercises:[
          { id:'1_2_1', title:'Unique departments', description:'List all **unique department names**. Each should appear only once.', hint:'DISTINCT eliminates duplicates — place it right after SELECT.', reference_sql:'SELECT DISTINCT department FROM employees', ordered:false, example:{columns:['department'],rows:[['Engineering'],['Marketing'],['HR'],['Finance']],note:'All 4 rows'}},
          { id:'1_2_2', title:'Filter by department', description:'Find all employees in **Engineering**. Return `first_name`, `last_name`, and `department`.', hint:"WHERE department = 'Engineering'", reference_sql:"SELECT first_name, last_name, department FROM employees WHERE department = 'Engineering'", ordered:false, example:{columns:['first_name','last_name','department'],rows:[['Alice','Johnson','Engineering']],note:'1 of 8 rows shown'}},
          { id:'1_2_3', title:'Filter by salary', description:'Find employees with salary **strictly greater than 75,000**. Return `first_name`, `last_name`, and `salary`.', hint:'Use the > operator in WHERE.', reference_sql:'SELECT first_name, last_name, salary FROM employees WHERE salary > 75000', ordered:false, example:{columns:['first_name','last_name','salary'],rows:[['Alice','Johnson',92000.0]],note:'1 of 7 rows shown'}},
        ],
      },
      { id:'1_3', number:3, title:'Advanced Filtering', focus:'AND / OR / IN / BETWEEN / LIKE', target:'4 questions',
        exercises:[
          { id:'1_3_1', title:'Filter with IN', description:'Find employees in **Engineering** or **HR**. Use the `IN` operator.', hint:"IN ('val1', 'val2') checks if a column matches any value in the list.", reference_sql:"SELECT first_name, last_name, department FROM employees WHERE department IN ('Engineering', 'HR')", ordered:false, example:{columns:['first_name','last_name','department'],rows:[['Alice','Johnson','Engineering']],note:'1 of 12 rows shown'}},
          { id:'1_3_2', title:'Filter with BETWEEN', description:'List employees with salary **between 60,000 and 85,000** (inclusive).', hint:'BETWEEN a AND b is inclusive on both ends.', reference_sql:'SELECT first_name, last_name, salary FROM employees WHERE salary BETWEEN 60000 AND 85000', ordered:false, example:{columns:['first_name','last_name','salary'],rows:[['Carol','Williams',85000.0]],note:'1 of 9 rows shown'}},
          { id:'1_3_3', title:'Filter with LIKE', description:"Find employees whose **first name begins with 'A'**.", hint:"LIKE 'A%' — % matches zero or more characters.", reference_sql:"SELECT first_name, last_name FROM employees WHERE first_name LIKE 'A%'", ordered:false, example:{columns:['first_name','last_name'],rows:[['Alice','Johnson']],note:'1 row total'}},
          { id:'1_3_4', title:'Combine AND', description:'List employees in **Finance** who earn more than **70,000**.', hint:'AND requires all conditions to pass.', reference_sql:"SELECT first_name, last_name, department, salary FROM employees WHERE department = 'Finance' AND salary > 70000", ordered:false, example:{columns:['first_name','last_name','department','salary'],rows:[['Henry','Moore','Finance',95000.0]],note:'1 of 2 rows shown'}},
        ],
      },
      { id:'1_4', number:4, title:'NULL Handling', focus:'IS NULL / IS NOT NULL', target:'3 questions',
        exercises:[
          { id:'1_4_1', title:'Find rows with no manager', description:'Find employees who **do not report to any manager** (`manager_id` is NULL). Return `first_name` and `last_name`.', hint:'Never compare with = NULL. Use IS NULL instead.', reference_sql:'SELECT first_name, last_name FROM employees WHERE manager_id IS NULL', ordered:false, example:{columns:['first_name','last_name'],rows:[['Alice','Johnson'],['Carol','Williams']],note:'2 of 6 rows shown'}},
          { id:'1_4_2', title:'Find rows with a manager', description:'List employees who **have a manager** (`manager_id` is not NULL). Return `first_name`, `last_name`, and `manager_id`.', hint:'IS NOT NULL checks that a column has a value.', reference_sql:'SELECT first_name, last_name, manager_id FROM employees WHERE manager_id IS NOT NULL', ordered:false, example:{columns:['first_name','last_name','manager_id'],rows:[['Bob','Smith',1]],note:'1 of 14 rows shown'}},
          { id:'1_4_3', title:'Find missing email', description:'Find employees whose **email is not recorded** (`email` is NULL).', hint:"NULL means 'no value stored'. Use IS NULL to detect it.", reference_sql:'SELECT first_name, last_name FROM employees WHERE email IS NULL', ordered:false, example:{columns:['first_name','last_name'],rows:[['Grace','Wilson'],['Karen','Thomas']],note:'2 rows total'}},
        ],
      },
      { id:'1_5', number:5, title:'Sorting and Limiting', focus:'ORDER BY and LIMIT', target:'3 questions',
        exercises:[
          { id:'1_5_1', title:'Sort descending', description:'List all 20 employees sorted by `salary` from **highest to lowest**.', hint:'ORDER BY salary DESC', reference_sql:'SELECT first_name, last_name, salary FROM employees ORDER BY salary DESC', ordered:true, example:{columns:['first_name','last_name','salary'],rows:[['Frank','Miller',110000.0]],note:'1 of 20 rows shown'}},
          { id:'1_5_2', title:'Top N rows', description:'Show the **5 highest-paid employees**, ordered highest to lowest.', hint:'ORDER BY salary DESC LIMIT 5', reference_sql:'SELECT first_name, last_name, salary FROM employees ORDER BY salary DESC LIMIT 5', ordered:true, example:{columns:['first_name','last_name','salary'],rows:[['Frank','Miller',110000.0],['Tina','Rodriguez',105000.0]],note:'2 of 5 rows shown'}},
          { id:'1_5_3', title:'Most recent hires', description:'Find the **3 most recently hired employees**. Return `first_name`, `last_name`, and `hire_date`.', hint:'ORDER BY hire_date DESC — YYYY-MM-DD strings sort correctly as text.', reference_sql:'SELECT first_name, last_name, hire_date FROM employees ORDER BY hire_date DESC LIMIT 3', ordered:true, example:{columns:['first_name','last_name','hire_date'],rows:[['Karen','Thomas','2023-03-20']],note:'1 of 3 rows shown'}},
        ],
      },
      { id:'1_6', number:6, title:'Mixed Single-Table Practice', focus:'Combine Chapter 1 concepts', target:'4 questions',
        exercises:[
          { id:'1_6_1', title:'Filter + sort + limit', description:'Find the **top 3 highest-paid employees in Engineering**.', hint:'Chain WHERE → ORDER BY → LIMIT.', reference_sql:"SELECT first_name, last_name, salary FROM employees WHERE department = 'Engineering' ORDER BY salary DESC LIMIT 3", ordered:true, example:{columns:['first_name','last_name','salary'],rows:[['Frank','Miller',110000.0]],note:'1 of 3 rows shown'}},
          { id:'1_6_2', title:'AND + sort', description:'List employees in **New York** earning **more than 70,000**, sorted by salary descending.', hint:'Combine two WHERE conditions with AND, then ORDER BY salary DESC.', reference_sql:"SELECT first_name, last_name, city, salary FROM employees WHERE city = 'New York' AND salary > 70000 ORDER BY salary DESC", ordered:true, example:{columns:['first_name','last_name','city','salary'],rows:[['Tina','Rodriguez','New York',105000.0]],note:'1 of 4 rows shown'}},
          { id:'1_6_3', title:'LIKE + filter', description:"Find employees whose `job_title` contains the word **'Manager'** anywhere.", hint:"LIKE '%Manager%'", reference_sql:"SELECT first_name, last_name, job_title FROM employees WHERE job_title LIKE '%Manager%'", ordered:false, example:{columns:['first_name','last_name','job_title'],rows:[['Carol','Williams','Marketing Manager']],note:'1 of 3 rows shown'}},
          { id:'1_6_4', title:'DISTINCT + WHERE', description:'List unique **cities** that have at least one employee earning **more than 80,000**.', hint:'Filter with WHERE salary > 80000, then DISTINCT city.', reference_sql:'SELECT DISTINCT city FROM employees WHERE salary > 80000', ordered:false, example:{columns:['city'],rows:[['New York']],note:'1 of 3 rows shown'}},
        ],
      },
    ],
  },
];

// Build exercise index
const EXERCISE_INDEX = {};
CHAPTERS.forEach(ch => {
  ch.levels.forEach(lv => {
    lv.exercises.forEach(ex => {
      EXERCISE_INDEX[ex.id] = { ex, schema: ch.schema };
    });
  });
});

function runOnSchema(schema, sql) {
  const db = new Database(':memory:');
  db.exec(schema);
  const stmt = db.prepare(sql);
  const rows = stmt.all();
  const cols = rows.length ? Object.keys(rows[0]) : [];
  db.close();
  return { cols, rows: rows.map(r => cols.map(c => r[c])) };
}

function checkResult(uCols, uRows, rCols, rRows, ordered) {
  const norm = (cols, rows) => {
    const lower = cols.map(c => c.toLowerCase());
    return rows.map(r => lower.map((_, i) => (r[i] == null ? '' : String(r[i]))));
  };

  const uLower = uCols.map(c => c.toLowerCase()).sort().join(',');
  const rLower = rCols.map(c => c.toLowerCase()).sort().join(',');
  if (uLower !== rLower) return { correct: false, message: `Column mismatch. Expected: [${rCols.join(', ')}]. Got: [${uCols.join(', ')}].` };

  const colMap = rCols.map(c => uCols.findIndex(u => u.toLowerCase() === c.toLowerCase()));
  const uNorm  = uRows.map(r => colMap.map(i => (r[i] == null ? '' : String(r[i]))));
  const rNorm  = rRows.map(r => r.map(v => (v == null ? '' : String(v))));

  if (ordered) {
    const match = JSON.stringify(uNorm) === JSON.stringify(rNorm);
    if (match) return { correct: true, message: `Correct! ${rNorm.length} row(s) in the right order.` };
    const sameSet = JSON.stringify([...uNorm].sort()) === JSON.stringify([...rNorm].sort());
    if (sameSet) return { correct: false, message: 'The rows are right but the order is wrong. Check your ORDER BY.' };
    return { correct: false, message: `Not quite. Expected ${rNorm.length} row(s), got ${uNorm.length}.` };
  } else {
    const uSorted = JSON.stringify([...uNorm].sort());
    const rSorted = JSON.stringify([...rNorm].sort());
    if (uSorted === rSorted) return { correct: true, message: `Correct! ${rNorm.length} row(s) matched.` };
    if (uNorm.length < rNorm.length) return { correct: false, message: `Too few rows — got ${uNorm.length}, expected ${rNorm.length}.` };
    if (uNorm.length > rNorm.length) return { correct: false, message: `Too many rows — got ${uNorm.length}, expected ${rNorm.length}.` };
    return { correct: false, message: 'Row count matches but some values are wrong.' };
  }
}

// ── Routes ───────────────────────────────────────────────────────────

app.post('/api/session', (req, res) => {
  ensureSessionsDir();
  const id = uuidv4().replace(/-/g, '');
  const db = new Database(dbPath(id));
  db.close();
  res.json({ session_id: id });
});

app.post('/api/upload', upload.array('files'), (req, res) => {
  ensureSessionsDir();
  const id = req.body.session_id || uuidv4().replace(/-/g, '');
  let db;
  try {
    db = new Database(dbPath(id));
    for (const file of req.files || []) {
      const tableName = path.basename(file.originalname, path.extname(file.originalname)).replace(/[^a-zA-Z0-9_]/g, '_');
      const records   = parseCsv(file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true });
      if (!records.length) continue;
      const origCols  = Object.keys(records[0]);
      const safeCols  = origCols.map(c => c.trim().replace(/[^a-zA-Z0-9_]/g, '_'));
      db.exec(`DROP TABLE IF EXISTS "${tableName}"`);
      db.exec(`CREATE TABLE "${tableName}" (${safeCols.map(c => `"${c}" TEXT`).join(', ')})`);
      const ins = db.prepare(`INSERT INTO "${tableName}" VALUES (${safeCols.map(() => '?').join(', ')})`);
      db.exec('BEGIN');
      records.forEach(r => ins.run(origCols.map(c => r[c] ?? null)));
      db.exec('COMMIT');
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => ({
      name: r.name,
      rows: db.prepare(`SELECT COUNT(*) AS c FROM "${r.name}"`).get().c,
      columns: db.prepare(`PRAGMA table_info("${r.name}")`).all().map(c => ({ name: c.name, type: c.type })),
    }));
    db.close();
    res.json({ session_id: id, tables });
  } catch (e) {
    if (db) try { db.close(); } catch {}
    res.status(400).json({ detail: e.message });
  }
});

app.post('/api/parse', upload.none(), (req, res) => {
  const sql = (req.body.sql || '').trim().replace(/;+$/, '');
  if (!sql) return res.json({ graph: { nodes:[], links:[] }, tables:[], stages:[], aggs:[], ctes:[], windows:[], performance:[], inferred_columns:{} });

  let ast;
  try {
    const result = sqlParser.astify(sql, { database: 'MySQL' });
    ast = Array.isArray(result) ? result[0] : result;
  } catch (e) {
    return res.json({ error: e.message });
  }

  const graph    = buildGraph(ast);
  const ctes     = extractCtes(ast);
  const stages   = extractStages(ast);
  const aggs     = extractAggs(ast);
  const windows  = extractWindows(ast);
  const perf     = analyzePerformance(ast, sql);
  const tables   = graph.nodes.filter(n => !n.isCTE && !n.isSubquery && !n.isResult).map(n => n.label);

  res.json({ graph, tables, stages, aggs, ctes, windows, performance: perf, inferred_columns: {} });
});

const FORBIDDEN_KW = ['insert','update','delete','drop','alter','attach','detach','vacuum'];

app.post('/api/execute', upload.none(), (req, res) => {
  const sql       = (req.body.sql || '').trim().replace(/;+$/, '');
  const sessionId = req.body.session_id;
  const explainMode = req.body.explainMode || 'query_plan';

  for (const kw of FORBIDDEN_KW) {
    if (new RegExp(`\\b${kw}\\b`, 'i').test(sql)) return res.status(400).json({ detail: `Forbidden keyword: ${kw}` });
  }

  const dp = dbPath(sessionId);
  if (!fs.existsSync(dp)) return res.json({ plan: [], sample: { columns:[], rows:[], is_simulated:true } });

  try {
    const db = new Database(dp, { readOnly: true });
    let plan = [], sample = { columns:[], rows:[] };

    if (explainMode === 'query_plan') {
      try { plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => ({ detail: r.detail || JSON.stringify(r) })); } catch {}
      try {
        const limited = /\blimit\b/i.test(sql) ? sql : `${sql} LIMIT 50`;
        const rows = db.prepare(limited).all();
        const cols = rows.length ? Object.keys(rows[0]) : [];
        sample = { columns: cols, rows: rows.map(r => cols.map(c => r[c])) };
      } catch {}
    } else {
      const rows = db.prepare(sql).all().slice(0, 1000);
      const cols = rows.length ? Object.keys(rows[0]) : [];
      sample = { columns: cols, rows: rows.map(r => cols.map(c => r[c])) };
    }
    db.close();
    res.json({ plan, sample });
  } catch (e) {
    res.status(500).json({ detail: e.message });
  }
});

app.post('/api/complexity', upload.none(), (req, res) => {
  const s     = (req.body.sql || '').toLowerCase();
  const joins = (s.match(/ join /g) || []).length;
  const aggs  = [' group by','count(','sum(','avg(','min(','max('].reduce((n, k) => n + (s.split(k).length - 1), 0);
  const subs  = (s.match(/\(select/g) || []).length;
  const tables = Math.max(1, (s.match(/ from /g) || []).length);
  const score  = joins * 1.0 + aggs * 0.8 + subs * 1.5 + tables * 0.3;
  res.json({ score, level: score < 2 ? 'Low' : score < 5 ? 'Medium' : 'High', joins, aggregations: aggs, subqueries: subs, tables });
});

app.post('/api/relations', upload.none(), (req, res) => {
  const dp = dbPath(req.body.session_id);
  if (!fs.existsSync(dp)) return res.json({ relations: [] });
  const db = new Database(dp, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  const rels = [];
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map(c => c.name);
    for (const c of cols.filter(c => c.endsWith('_id'))) {
      for (const ot of tables.filter(x => x !== t)) {
        if (db.prepare(`PRAGMA table_info("${ot}")`).all().map(cc => cc.name).includes(c)) {
          rels.push({ from_table: t, from_col: c, to_table: ot, to_col: c, confidence: 0.8 });
        }
      }
    }
  }
  db.close();
  res.json({ relations: rels });
});

app.get('/api/practice/chapters', (req, res) => {
  res.json(CHAPTERS.map(ch => ({
    id: ch.id, title: ch.title, goal: ch.goal, focus_tips: ch.focus_tips, schema_info: ch.schema_info,
    levels: ch.levels.map(lv => ({
      id: lv.id, number: lv.number, title: lv.title, focus: lv.focus, target: lv.target,
      exercises: lv.exercises.map(ex => ({
        id: ex.id, title: ex.title, description: ex.description,
        hint: ex.hint, ordered: ex.ordered, example: ex.example,
      })),
    })),
  })));
});

app.post('/api/practice/check', upload.none(), (req, res) => {
  const { exercise_id, user_sql } = req.body;
  const entry = EXERCISE_INDEX[exercise_id];
  if (!entry) return res.status(404).json({ detail: 'Exercise not found' });
  if (!user_sql?.trim().toLowerCase().startsWith('select'))
    return res.json({ correct: false, message: 'Only SELECT queries are allowed here.', error: true });

  try {
    const { cols: uCols, rows: uRows } = runOnSchema(entry.schema, user_sql);
    const { cols: rCols, rows: rRows } = runOnSchema(entry.schema, entry.ex.reference_sql);
    const result = checkResult(uCols, uRows, rCols, rRows, entry.ex.ordered);
    const preview = (cols, rows) => ({ columns: cols, rows: rows.slice(0, 8), total: rows.length });
    return res.json({
      ...result, error: false,
      user_result: preview(uCols, uRows),
      expected_result: result.correct ? null : preview(rCols, rRows),
    });
  } catch (e) {
    return res.json({ correct: false, message: `SQL error: ${e.message}`, error: true });
  }
});

// ── AI Chat ──────────────────────────────────────────────────────────

const CHAT_SYSTEM = 'You are an SQL teaching assistant embedded in QueryViz, an interactive SQL learning tool. ' +
  'Help users understand SQL concepts, write and debug queries, and learn best practices. ' +
  'Keep replies concise and educational. Format SQL code inside triple-backtick sql blocks. ' +
  'Do not answer questions unrelated to SQL or databases.';

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash-latest:generateContent';

app.post('/api/chat', upload.none(), async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY || '';
  if (!apiKey) return res.json({ reply: '⚠️ GEMINI_API_KEY is not set in Vercel environment variables.', error: true });

  const message = req.body.message || '';
  let history = [];
  try { history = JSON.parse(req.body.history || '[]'); } catch {}

  const contents = [
    ...history.filter(h => h.role && h.text).map(h => ({ role: h.role, parts: [{ text: h.text }] })),
    { role: 'user', parts: [{ text: message }] },
  ];

  try {
    const resp = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: CHAT_SYSTEM }] },
        contents,
        generationConfig: { maxOutputTokens: 800, temperature: 0.7 },
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      return res.json({ reply: `⚠️ Gemini API error ${resp.status}: ${errText.slice(0, 200)}`, error: true });
    }

    const data = await resp.json();
    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text
      || `⚠️ Empty response (finishReason: ${data?.candidates?.[0]?.finishReason || 'unknown'})`;
    res.json({ reply });
  } catch (e) {
    res.json({ reply: `⚠️ Network error: ${e.message}`, error: true });
  }
});

module.exports = app;
