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

// node-sql-parser represents a CTE's name as { type: 'default', value: '<name>' }, not a plain string
function cteName(name) { return typeof name === 'object' && name !== null ? name.value : name; }

function extractCtes(ast) {
  if (!ast?.with) return [];
  return ast.with.map(cte => {
    const inner = cte.stmt?.ast || cte.stmt;
    const tables = (inner?.from || []).map(f => f.table).filter(Boolean);
    return {
      name:   cteName(cte.name),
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
    const cteStmt = (ast.with || []).find(w => cteName(w.name) === cte.name)?.stmt;
    const cteAst = cteStmt?.ast || cteStmt;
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

const CH2_SCHEMA = `
DROP TABLE IF EXISTS orders;
CREATE TABLE orders (
  order_id INTEGER PRIMARY KEY, product_name TEXT NOT NULL, category TEXT NOT NULL,
  region TEXT NOT NULL, quantity INTEGER NOT NULL, amount REAL NOT NULL,
  order_date TEXT NOT NULL, customer_name TEXT NOT NULL
);
INSERT INTO orders VALUES
(1,'Wireless Mouse','Electronics','North',3,89.97,'2024-01-05','Liam Chen'),
(2,'Bluetooth Speaker','Electronics','South',2,79.98,'2024-01-12','Maya Patel'),
(3,'Laptop Stand','Electronics','East',1,45.00,'2024-01-18','Noah Kim'),
(4,'USB-C Hub','Electronics','West',4,119.96,'2024-02-02','Zoe Martinez'),
(5,'Mechanical Keyboard','Electronics','North',2,159.98,'2024-02-14','Liam Chen'),
(6,'Denim Jacket','Clothing','South',1,68.00,'2024-01-08','Ava Robinson'),
(7,'Running Shoes','Clothing','East',2,130.00,'2024-01-22','Ethan Brooks'),
(8,'Wool Sweater','Clothing','North',3,135.00,'2024-02-05','Sofia Torres'),
(9,'Graphic T-Shirt','Clothing','West',5,100.00,'2024-02-19','Zoe Martinez'),
(10,'Leather Belt','Clothing','South',1,32.00,'2024-03-01','Ava Robinson'),
(11,'Garden Hose','Home & Garden','East',1,24.99,'2024-01-10','Noah Kim'),
(12,'Ceramic Planter Set','Home & Garden','North',2,59.98,'2024-01-25','Sofia Torres'),
(13,'LED Desk Lamp','Home & Garden','West',3,89.97,'2024-02-08','Zoe Martinez'),
(14,'Cotton Bedding Set','Home & Garden','South',1,74.99,'2024-02-21','Ava Robinson'),
(15,'Kitchen Knife Set','Home & Garden','East',2,109.98,'2024-03-05','Ethan Brooks'),
(16,'Yoga Mat','Sports','North',4,79.96,'2024-01-15','Liam Chen'),
(17,'Basketball','Sports','South',2,39.98,'2024-01-29','Maya Patel'),
(18,'Dumbbell Set','Sports','West',1,89.99,'2024-02-11','Zoe Martinez'),
(19,'Camping Tent','Sports','East',1,149.99,'2024-02-26','Ethan Brooks'),
(20,'Cycling Helmet','Sports','North',2,99.98,'2024-03-10','Sofia Torres'),
(21,'Mystery Novel','Books','South',3,44.97,'2024-01-06','Maya Patel'),
(22,'Cookbook','Books','East',2,39.98,'2024-01-20','Noah Kim'),
(23,'Sci-Fi Trilogy Box Set','Books','North',1,54.99,'2024-02-15','Liam Chen'),
(24,'Children''s Picture Book','Books','West',5,74.95,'2024-03-12','Zoe Martinez');
`;

const CH3_SCHEMA = `
DROP TABLE IF EXISTS support_tickets;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS customer_profiles;
DROP TABLE IF EXISTS customers;

CREATE TABLE customers (
  customer_id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL,
  city TEXT NOT NULL, signup_date TEXT NOT NULL
);
INSERT INTO customers VALUES
(1,'Alice Johnson','alice.j@mail.com','New York','2022-03-10'),
(2,'Bob Smith','bob.s@mail.com','Chicago','2022-05-22'),
(3,'Carol Diaz','carol.d@mail.com','Austin','2021-11-02'),
(4,'David Kim','david.k@mail.com','Seattle','2023-01-15'),
(5,'Eva Brown','eva.b@mail.com','Denver','2022-07-08'),
(6,'Frank Lopez','frank.l@mail.com','Miami','2023-02-19'),
(7,'Grace Chen','grace.c@mail.com','Boston','2021-09-30'),
(8,'Henry Wright','henry.w@mail.com','Portland','2022-12-01'),
(9,'Iris Novak','iris.n@mail.com','New York','2023-04-05'),
(10,'Jack Turner','jack.t@mail.com','Dallas','2022-08-17'),
(11,'Karen Ali','karen.a@mail.com','Phoenix','2023-06-25'),
(12,'Leo Zhang','leo.z@mail.com','San Diego','2021-10-14');

CREATE TABLE customer_profiles (
  customer_id INTEGER PRIMARY KEY, membership_tier TEXT NOT NULL, loyalty_points INTEGER NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(customer_id)
);
INSERT INTO customer_profiles VALUES
(1,'Gold',1200),(2,'Silver',450),(4,'Gold',980),(5,'Bronze',150),
(6,'Silver',610),(8,'Gold',1450),(9,'Bronze',90),(10,'Silver',300),(12,'Gold',1600);

CREATE TABLE orders (
  order_id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, product TEXT NOT NULL,
  amount REAL NOT NULL, order_date TEXT NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(customer_id)
);
INSERT INTO orders VALUES
(1,1,'Laptop',1200.00,'2024-01-05'),
(2,1,'Mouse',25.00,'2024-01-10'),
(3,1,'Webcam',90.00,'2024-01-22'),
(4,2,'Phone',800.00,'2024-01-07'),
(5,2,'Headphones',150.00,'2024-01-18'),
(6,3,'Keyboard',75.00,'2024-01-12'),
(7,3,'Desk',550.00,'2024-01-28'),
(8,4,'Tablet',600.00,'2024-01-20'),
(9,4,'Monitor',350.00,'2024-02-05'),
(10,4,'Stand',60.00,'2024-02-10'),
(11,5,'Monitor',350.00,'2024-01-15'),
(12,5,'Lamp',45.00,'2024-02-05'),
(13,8,'Microphone',120.00,'2024-02-03'),
(14,8,'Chair',400.00,'2024-01-25'),
(15,8,'Notebook',15.00,'2024-02-08'),
(16,9,'Speaker',200.00,'2024-02-01'),
(17,10,'Desk Lamp',55.00,'2024-02-12'),
(18,10,'Backpack',80.00,'2024-02-18'),
(19,11,'Charger',25.00,'2024-02-20'),
(20,12,'Bookshelf',220.00,'2024-01-30'),
(21,12,'Rug',130.00,'2024-02-22'),
(22,12,'Curtains',95.00,'2024-03-01');

CREATE TABLE support_tickets (
  ticket_id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(customer_id)
);
INSERT INTO support_tickets VALUES
(1,1,'Late delivery','closed'),
(2,1,'Wrong item received','closed'),
(3,4,'Payment issue','open'),
(4,12,'Refund request','closed'),
(5,12,'Damaged item','open');
`;

const CH5_SCHEMA = `
DROP TABLE IF EXISTS sales_performance;
CREATE TABLE sales_performance (
  record_id INTEGER PRIMARY KEY, salesperson TEXT NOT NULL, region TEXT NOT NULL,
  month TEXT NOT NULL, revenue REAL NOT NULL
);
INSERT INTO sales_performance VALUES
(1,'Sam Rivera','West','2024-01',32000),
(2,'Sam Rivera','West','2024-02',35000),
(3,'Sam Rivera','West','2024-03',31000),
(4,'Sam Rivera','West','2024-04',40000),
(5,'Sam Rivera','West','2024-05',42000),
(6,'Sam Rivera','West','2024-06',45000),
(7,'Nina Patel','West','2024-01',28000),
(8,'Nina Patel','West','2024-02',30000),
(9,'Nina Patel','West','2024-03',33000),
(10,'Nina Patel','West','2024-04',29000),
(11,'Nina Patel','West','2024-05',31000),
(12,'Nina Patel','West','2024-06',34000),
(13,'Omar Ali','East','2024-01',50000),
(14,'Omar Ali','East','2024-02',48000),
(15,'Omar Ali','East','2024-03',52000),
(16,'Omar Ali','East','2024-04',55000),
(17,'Omar Ali','East','2024-05',53000),
(18,'Omar Ali','East','2024-06',58000),
(19,'Priya Shah','East','2024-01',22000),
(20,'Priya Shah','East','2024-02',25000),
(21,'Priya Shah','East','2024-03',24000),
(22,'Priya Shah','East','2024-04',27000),
(23,'Priya Shah','East','2024-05',30000),
(24,'Priya Shah','East','2024-06',28000);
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
      tables: [
        { name: 'employees', rows: 20, columns_detail: [
          ['employee_id', 'INTEGER', 'Primary key'],
          ['first_name',  'TEXT',    'First name'],
          ['last_name',   'TEXT',    'Last name'],
          ['department',  'TEXT',    'Engineering / Marketing / HR / Finance'],
          ['job_title',   'TEXT',    'Role in the company'],
          ['salary',      'REAL',    'Annual salary in USD'],
          ['hire_date',   'TEXT',    'Date hired (YYYY-MM-DD)'],
          ['city',        'TEXT',    'Work city'],
          ['email',       'TEXT',    'Email — may be NULL'],
          ['manager_id',  'INTEGER', 'FK → employee_id of manager, NULL for top-level'],
        ]},
      ],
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
  {
    id: 'chapter_2', title: 'Chapter 2: Aggregations & Grouping',
    goal: 'Learn to summarize data with aggregate functions and GROUP BY, then filter grouped results with HAVING — the foundation of reporting and analytics queries.',
    focus_tips: [
      'Aggregate functions (COUNT, SUM, AVG, MIN, MAX) collapse many rows into one summary value.',
      'Every non-aggregated column in SELECT must also appear in GROUP BY.',
      'WHERE filters individual rows before grouping; HAVING filters whole groups after aggregation — they are not interchangeable.',
      'GROUP BY can take multiple columns to build finer-grained summaries.',
      'Combine GROUP BY, HAVING, ORDER BY, and LIMIT to answer real reporting questions like "top 3 categories by revenue."',
    ],
    schema: CH2_SCHEMA,
    schema_info: {
      tables: [
        { name: 'orders', rows: 24, columns_detail: [
          ['order_id',      'INTEGER', 'Primary key'],
          ['product_name',  'TEXT',    'Name of the product ordered'],
          ['category',      'TEXT',    'Electronics / Clothing / Home & Garden / Sports / Books'],
          ['region',        'TEXT',    'North / South / East / West'],
          ['quantity',      'INTEGER', 'Number of units in the order'],
          ['amount',        'REAL',    'Total order amount in USD'],
          ['order_date',    'TEXT',    'Date the order was placed (YYYY-MM-DD)'],
          ['customer_name', 'TEXT',    'Name of the customer who placed the order'],
        ]},
      ],
      note: '24 rows — categories: Electronics, Clothing, Home & Garden, Sports, Books; regions: North, South, East, West.',
    },
    levels: [
      { id:'2_1', number:1, title:'Aggregate Basics', focus:'COUNT, SUM, AVG, MIN, MAX', target:'4 questions',
        exercises:[
          { id:'2_1_1', title:'Count all orders', description:'Find the **total number of orders** in the table.', hint:'COUNT(*) counts every row.', reference_sql:'SELECT COUNT(*) AS total_orders FROM orders', ordered:false, example:{columns:['total_orders'],rows:[[24]],note:'Single row'}},
          { id:'2_1_2', title:'Total units sold', description:'Find the **total number of units** sold across all orders (sum of `quantity`).', hint:'SUM(quantity) adds up every value in the column.', reference_sql:'SELECT SUM(quantity) AS total_units FROM orders', ordered:false, example:{columns:['total_units'],rows:[[54]],note:'Single row'}},
          { id:'2_1_3', title:'Average order amount', description:'Find the **average order amount** (`amount`) across all orders.', hint:'AVG(amount) returns the mean of the column.', reference_sql:'SELECT AVG(amount) AS avg_amount FROM orders', ordered:false, example:{columns:['avg_amount'],rows:[[83.11]],note:'Single row, rounded for display'}},
          { id:'2_1_4', title:'Smallest and largest order', description:'Find the **smallest** and **largest** order amounts. Return them as `min_amount` and `max_amount`.', hint:'MIN(amount) and MAX(amount) can be selected together in one query.', reference_sql:'SELECT MIN(amount) AS min_amount, MAX(amount) AS max_amount FROM orders', ordered:false, example:{columns:['min_amount','max_amount'],rows:[[24.99,159.98]],note:'Single row'}},
        ],
      },
      { id:'2_2', number:2, title:'Grouped Results', focus:'GROUP BY on one column', target:'3 questions',
        exercises:[
          { id:'2_2_1', title:'Orders per category', description:'Find the **number of orders** in each `category`. Return `category` and `order_count`.', hint:'GROUP BY category, then COUNT(*).', reference_sql:'SELECT category, COUNT(*) AS order_count FROM orders GROUP BY category', ordered:false, example:{columns:['category','order_count'],rows:[['Books',4],['Clothing',5]],note:'2 of 5 rows shown'}},
          { id:'2_2_2', title:'Units sold per region', description:'Find the **total units sold** (`quantity`) in each `region`. Return `region` and `total_units`.', hint:'GROUP BY region, then SUM(quantity).', reference_sql:'SELECT region, SUM(quantity) AS total_units FROM orders GROUP BY region', ordered:false, example:{columns:['region','total_units'],rows:[['East',9],['North',17]],note:'2 of 4 rows shown'}},
          { id:'2_2_3', title:'Average amount per category', description:'Find the **average order amount** for each `category`. Return `category` and `avg_amount`.', hint:'GROUP BY category, then AVG(amount).', reference_sql:'SELECT category, AVG(amount) AS avg_amount FROM orders GROUP BY category', ordered:false, example:{columns:['category','avg_amount'],rows:[['Clothing',93.0],['Electronics',98.978]],note:'2 of 5 rows shown'}},
        ],
      },
      { id:'2_3', number:3, title:'Multi-Column Grouping', focus:'GROUP BY on two columns', target:'3 questions',
        exercises:[
          { id:'2_3_1', title:'Orders per category and region', description:'Find the **number of orders** for every `category` and `region` combination. Return `category`, `region`, and `order_count`.', hint:'GROUP BY category, region — order matters for the column list, not the grouping.', reference_sql:'SELECT category, region, COUNT(*) AS order_count FROM orders GROUP BY category, region', ordered:false, example:{columns:['category','region','order_count'],rows:[['Books','East',1],['Clothing','South',2]],note:'2 of 20 rows shown'}},
          { id:'2_3_2', title:'Revenue per region and category', description:'Find the **total revenue** (`amount`) for every `region` and `category` combination. Return `region`, `category`, and `total_revenue`.', hint:'GROUP BY region, category, then SUM(amount).', reference_sql:'SELECT region, category, SUM(amount) AS total_revenue FROM orders GROUP BY region, category', ordered:false, example:{columns:['region','category','total_revenue'],rows:[['East','Books',39.98],['East','Clothing',130.0]],note:'2 of 20 rows shown'}},
          { id:'2_3_3', title:'Largest order per category and region', description:'Find the **largest single order amount** for every `category` and `region` combination. Return `category`, `region`, and `max_amount`.', hint:'GROUP BY category, region, then MAX(amount).', reference_sql:'SELECT category, region, MAX(amount) AS max_amount FROM orders GROUP BY category, region', ordered:false, example:{columns:['category','region','max_amount'],rows:[['Books','East',39.98],['Books','North',54.99]],note:'2 of 20 rows shown'}},
        ],
      },
      { id:'2_4', number:4, title:'Aggregate Filtering', focus:'HAVING with grouped output', target:'4 questions',
        exercises:[
          { id:'2_4_1', title:'Categories with more than 4 orders', description:'Find categories that have **more than 4 orders**. Return `category` and `order_count`.', hint:'Filter groups with HAVING COUNT(*) > 4 — WHERE cannot reference an aggregate.', reference_sql:'SELECT category, COUNT(*) AS order_count FROM orders GROUP BY category HAVING COUNT(*) > 4', ordered:false, example:{columns:['category','order_count'],rows:[['Clothing',5],['Electronics',5]],note:'2 of 4 rows shown'}},
          { id:'2_4_2', title:'Regions selling more than 10 units', description:'Find regions where the **total units sold exceeds 10**. Return `region` and `total_units`.', hint:'GROUP BY region, then HAVING SUM(quantity) > 10.', reference_sql:'SELECT region, SUM(quantity) AS total_units FROM orders GROUP BY region HAVING SUM(quantity) > 10', ordered:false, example:{columns:['region','total_units'],rows:[['North',17],['West',18]],note:'2 rows total'}},
          { id:'2_4_3', title:'Categories with high average order value', description:'Find categories with an **average order amount above 90**. Return `category` and `avg_amount`.', hint:'GROUP BY category, then HAVING AVG(amount) > 90.', reference_sql:'SELECT category, AVG(amount) AS avg_amount FROM orders GROUP BY category HAVING AVG(amount) > 90', ordered:false, example:{columns:['category','avg_amount'],rows:[['Clothing',93.0],['Electronics',98.978]],note:'3 rows total'}},
          { id:'2_4_4', title:'Regions with revenue above 450', description:'Find regions whose **total revenue exceeds 450**. Return `region` and `total_revenue`.', hint:'GROUP BY region, then HAVING SUM(amount) > 450.', reference_sql:'SELECT region, SUM(amount) AS total_revenue FROM orders GROUP BY region HAVING SUM(amount) > 450', ordered:false, example:{columns:['region','total_revenue'],rows:[['East',499.94],['North',679.86]],note:'3 of 3 rows shown'}},
        ],
      },
      { id:'2_5', number:5, title:'WHERE vs HAVING', focus:'Row filtering vs group filtering', target:'4 questions',
        exercises:[
          { id:'2_5_1', title:'Units sold in February, per category', description:'Find the **total units sold in February 2024** for each `category`. Return `category` and `total_units`.', hint:"Filter rows first with WHERE order_date LIKE '2024-02%', then GROUP BY category.", reference_sql:"SELECT category, SUM(quantity) AS total_units FROM orders WHERE order_date LIKE '2024-02%' GROUP BY category", ordered:false, example:{columns:['category','total_units'],rows:[['Clothing',8],['Electronics',6]],note:'2 of 5 rows shown'}},
          { id:'2_5_2', title:'Orders per category in the North region', description:"Find the **number of orders per category**, counting only orders from the **North** region.", hint:"WHERE filters rows before grouping — WHERE region = 'North', then GROUP BY category.", reference_sql:"SELECT category, COUNT(*) AS order_count FROM orders WHERE region = 'North' GROUP BY category", ordered:false, example:{columns:['category','order_count'],rows:[['Electronics',2],['Sports',2]],note:'2 of 5 rows shown'}},
          { id:'2_5_3', title:'Categories selling over 10 units', description:'Find categories where the **combined quantity sold is more than 10**. Return `category` and `total_units`.', hint:'This filters the grouped totals, so it needs HAVING, not WHERE.', reference_sql:'SELECT category, SUM(quantity) AS total_units FROM orders GROUP BY category HAVING SUM(quantity) > 10', ordered:false, example:{columns:['category','total_units'],rows:[['Books',11],['Clothing',12]],note:'3 rows total'}},
          { id:'2_5_4', title:'Combine WHERE and HAVING', description:"Excluding the **West** region, find categories that still have **at least 4 orders**. Return `category` and `order_count`.", hint:"WHERE region != 'West' removes rows first, then GROUP BY category HAVING COUNT(*) >= 4 filters the groups.", reference_sql:"SELECT category, COUNT(*) AS order_count FROM orders WHERE region != 'West' GROUP BY category HAVING COUNT(*) >= 4", ordered:false, example:{columns:['category','order_count'],rows:[['Clothing',4],['Electronics',4]],note:'4 rows total'}},
        ],
      },
      { id:'2_6', number:6, title:'Mixed Aggregate Practice', focus:'Combine aggregates, grouping, HAVING, and sorting', target:'5 questions',
        exercises:[
          { id:'2_6_1', title:'Top 3 categories by revenue', description:'Find the **top 3 categories by total revenue**, ordered from highest to lowest. Return `category` and `total_revenue`.', hint:'GROUP BY category, ORDER BY total_revenue DESC, LIMIT 3.', reference_sql:'SELECT category, SUM(amount) AS total_revenue FROM orders GROUP BY category ORDER BY total_revenue DESC LIMIT 3', ordered:true, example:{columns:['category','total_revenue'],rows:[['Electronics',494.89],['Clothing',465.0]],note:'2 of 3 rows shown'}},
          { id:'2_6_2', title:'Regions with above-average order value', description:'Find regions with an **average order amount above 70**, sorted from **highest to lowest** average. Return `region` and `avg_amount`.', hint:'GROUP BY region, HAVING AVG(amount) > 70, then ORDER BY avg_amount DESC.', reference_sql:'SELECT region, AVG(amount) AS avg_amount FROM orders GROUP BY region HAVING AVG(amount) > 70 ORDER BY avg_amount DESC', ordered:true, example:{columns:['region','avg_amount'],rows:[['North',97.12],['West',94.97]],note:'3 rows total'}},
          { id:'2_6_3', title:'Rank category/region combos by order count', description:'For every `category` and `region` combination, find the `order_count`. Sort by **order_count descending**, then by `category` and `region` alphabetically to break ties.', hint:'GROUP BY category, region, then ORDER BY order_count DESC, category, region.', reference_sql:'SELECT category, region, COUNT(*) AS order_count FROM orders GROUP BY category, region ORDER BY order_count DESC, category, region', ordered:true, example:{columns:['category','region','order_count'],rows:[['Clothing','South',2],['Electronics','North',2]],note:'2 of 20 rows shown'}},
          { id:'2_6_4', title:'Best-selling regions by quantity', description:'Find regions that sold **more than 10 units total**, ordered from **highest to lowest** total units. Return `region` and `total_units`.', hint:'GROUP BY region, HAVING SUM(quantity) > 10, then ORDER BY total_units DESC.', reference_sql:'SELECT region, SUM(quantity) AS total_units FROM orders GROUP BY region HAVING SUM(quantity) > 10 ORDER BY total_units DESC', ordered:true, example:{columns:['region','total_units'],rows:[['West',18],['North',17]],note:'2 rows total'}},
          { id:'2_6_5', title:'Top combos since February', description:"Looking only at orders from **2024-02-01 onward**, find `category`/`region` combinations with **total revenue above 50**. Return the **top 5** by `total_revenue`, highest first.", hint:"WHERE order_date >= '2024-02-01', GROUP BY category, region, HAVING SUM(amount) > 50, ORDER BY total_revenue DESC LIMIT 5.", reference_sql:"SELECT category, region, SUM(amount) AS total_revenue FROM orders WHERE order_date >= '2024-02-01' GROUP BY category, region HAVING SUM(amount) > 50 ORDER BY total_revenue DESC LIMIT 5", ordered:true, example:{columns:['category','region','total_revenue'],rows:[['Electronics','North',159.98],['Sports','East',149.99]],note:'2 of 5 rows shown'}},
        ],
      },
    ],
  },
  {
    id: 'chapter_3', title: 'Chapter 3: JOINs & Relationships',
    goal: 'Learn how tables relate through primary and foreign keys, and how to combine them correctly with INNER and LEFT JOIN — including the classic mistakes that silently corrupt results.',
    focus_tips: [
      'Every JOIN needs a condition that matches a foreign key to the primary key it references — get this wrong and the results are meaningless.',
      'INNER JOIN only keeps rows with a match in both tables; LEFT JOIN keeps every row from the left table and fills in NULLs when there is no match.',
      'Test IS NULL on a column from the right-hand table after a LEFT JOIN to find rows with no match.',
      'Joining a table with a one-to-many relationship multiplies rows — joining two such tables at once multiplies them again, inflating COUNT and SUM.',
      'Always sanity-check a join\'s row count against what you expect before trusting an aggregate built on top of it.',
    ],
    schema: CH3_SCHEMA,
    schema_info: {
      tables: [
        { name: 'customers', rows: 12, columns_detail: [
          ['customer_id', 'INTEGER', 'Primary key'],
          ['name',        'TEXT',    'Customer full name'],
          ['email',       'TEXT',    'Contact email'],
          ['city',        'TEXT',    'Home city — not unique per customer'],
          ['signup_date', 'TEXT',    'Date the customer signed up (YYYY-MM-DD)'],
        ]},
        { name: 'customer_profiles', rows: 9, columns_detail: [
          ['customer_id',     'INTEGER', 'Primary key, FK → customers.customer_id (one-to-one, not every customer has one)'],
          ['membership_tier', 'TEXT',    'Bronze / Silver / Gold'],
          ['loyalty_points',  'INTEGER', 'Accumulated loyalty points'],
        ]},
        { name: 'orders', rows: 22, columns_detail: [
          ['order_id',    'INTEGER', 'Primary key'],
          ['customer_id', 'INTEGER', 'FK → customers.customer_id (one-to-many)'],
          ['product',     'TEXT',    'Product name'],
          ['amount',      'REAL',    'Order amount in USD'],
          ['order_date',  'TEXT',    'Date the order was placed (YYYY-MM-DD)'],
        ]},
        { name: 'support_tickets', rows: 5, columns_detail: [
          ['ticket_id',   'INTEGER', 'Primary key'],
          ['customer_id', 'INTEGER', 'FK → customers.customer_id (one-to-many)'],
          ['subject',     'TEXT',    'Ticket subject line'],
          ['status',      'TEXT',    'open / closed'],
        ]},
      ],
      note: '12 customers, 9 profiles (one-to-one, partially filled), 22 orders and 5 support tickets (both one-to-many).',
    },
    levels: [
      { id:'3_1', number:1, title:'Keys and Relationships', focus:'Primary key, foreign key, one-to-many, one-to-one', target:'4 questions',
        exercises:[
          { id:'3_1_1', title:'Which customers have placed orders?', description:'The `orders` table stores a **customer_id** column — a foreign key pointing back to `customers.customer_id`. Find the distinct `customer_id` values that appear in `orders`, sorted ascending.', hint:'SELECT DISTINCT customer_id FROM orders, then ORDER BY it.', reference_sql:'SELECT DISTINCT customer_id FROM orders ORDER BY customer_id', ordered:false, example:{columns:['customer_id'],rows:[[1],[2],[3]],note:'3 of 10 rows shown'}},
          { id:'3_1_2', title:'Count all customers', description:'Find the **total number of customers** in the `customers` table.', hint:'COUNT(*) on customers.', reference_sql:'SELECT COUNT(*) AS total_customers FROM customers', ordered:false, example:{columns:['total_customers'],rows:[[12]],note:'Single row'}},
          { id:'3_1_3', title:'A one-to-one relationship, partially filled', description:'`customer_profiles` has **at most one row per customer** — a one-to-one relationship with `customers` — but not every customer has a profile yet. Find how many rows exist in `customer_profiles`.', hint:'COUNT(*) on customer_profiles.', reference_sql:'SELECT COUNT(*) AS total_profiles FROM customer_profiles', ordered:false, example:{columns:['total_profiles'],rows:[[9]],note:'Single row — fewer than the 12 customers'}},
          { id:'3_1_4', title:'Spot the one-to-many relationship', description:'Compare the **total number of orders** to the **number of distinct customers who placed at least one order**. Return them as `total_orders` and `customers_with_orders`.', hint:'COUNT(*) counts every order row; COUNT(DISTINCT customer_id) counts unique customers.', reference_sql:'SELECT COUNT(*) AS total_orders, COUNT(DISTINCT customer_id) AS customers_with_orders FROM orders', ordered:false, example:{columns:['total_orders','customers_with_orders'],rows:[[22,10]],note:'Single row — more orders than customers means one-to-many'}},
        ],
      },
      { id:'3_2', number:2, title:'Basic Joins', focus:'INNER JOIN using the correct key', target:'4 questions',
        exercises:[
          { id:'3_2_1', title:'Join customers to their orders', description:'For every order, show the **customer name** and the **product** ordered. Join `customers` to `orders` on the customer id.', hint:'JOIN orders o ON c.customer_id = o.customer_id.', reference_sql:'SELECT c.name, o.product FROM customers c JOIN orders o ON c.customer_id = o.customer_id', ordered:false, example:{columns:['name','product'],rows:[['Alice Johnson','Laptop'],['Alice Johnson','Mouse']],note:'2 of 22 rows shown'}},
          { id:'3_2_2', title:'Join customers to their profile', description:"Show each customer's `name` and `membership_tier` by joining `customers` to `customer_profiles`. Only customers with a profile should appear.", hint:'An INNER JOIN automatically drops customers with no matching profile row.', reference_sql:'SELECT c.name, p.membership_tier FROM customers c JOIN customer_profiles p ON c.customer_id = p.customer_id', ordered:false, example:{columns:['name','membership_tier'],rows:[['Alice Johnson','Gold'],['Bob Smith','Silver']],note:'2 of 9 rows shown'}},
          { id:'3_2_3', title:'Join with a filter', description:'Find every order **over 300** in amount, showing `name`, `product`, and `amount`.', hint:'Join first, then add WHERE o.amount > 300.', reference_sql:'SELECT c.name, o.product, o.amount FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE o.amount > 300', ordered:false, example:{columns:['name','product','amount'],rows:[['Alice Johnson','Laptop',1200.0],['Bob Smith','Phone',800.0]],note:'2 of 7 rows shown'}},
          { id:'3_2_4', title:'Total spend per customer', description:'Join `customers` to `orders` and compute the **total amount spent** by each customer who has at least one order. Return `name` and `total_spent`.', hint:'JOIN, then GROUP BY c.name and SUM(o.amount).', reference_sql:'SELECT c.name, SUM(o.amount) AS total_spent FROM customers c JOIN orders o ON c.customer_id = o.customer_id GROUP BY c.name', ordered:false, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['Bob Smith',950.0]],note:'2 of 10 rows shown'}},
        ],
      },
      { id:'3_3', number:3, title:'Keeping Unmatched Rows', focus:'LEFT JOIN and NULLs after join', target:'4 questions',
        exercises:[
          { id:'3_3_1', title:'Keep every customer, matched or not', description:'List every customer\'s `name` alongside any `product` they ordered. Customers with **no orders** should still appear, with `product` as NULL.', hint:'LEFT JOIN keeps all rows from customers, even without a match in orders.', reference_sql:'SELECT c.name, o.product FROM customers c LEFT JOIN orders o ON c.customer_id = o.customer_id', ordered:false, example:{columns:['name','product'],rows:[['Alice Johnson','Laptop'],['Frank Lopez',null]],note:'2 of 24 rows shown'}},
          { id:'3_3_2', title:'Find customers with no orders', description:'Using a LEFT JOIN, find customers who have **never placed an order**. Return just `name`.', hint:'LEFT JOIN customers to orders, then filter WHERE o.order_id IS NULL.', reference_sql:'SELECT c.name FROM customers c LEFT JOIN orders o ON c.customer_id = o.customer_id WHERE o.order_id IS NULL', ordered:false, example:{columns:['name'],rows:[['Frank Lopez'],['Grace Chen']],note:'2 rows total'}},
          { id:'3_3_3', title:'Find customers with no profile', description:'Using a LEFT JOIN, find customers who **do not have a profile** in `customer_profiles`. Return just `name`.', hint:'LEFT JOIN customers to customer_profiles, then filter WHERE p.customer_id IS NULL.', reference_sql:'SELECT c.name FROM customers c LEFT JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.customer_id IS NULL', ordered:false, example:{columns:['name'],rows:[['Carol Diaz'],['Grace Chen'],['Karen Ali']],note:'3 rows total'}},
          { id:'3_3_4', title:'Order count including zero', description:'For every customer, show `name` and their **number of orders** — customers with none should show `0`, not disappear.', hint:'LEFT JOIN, then COUNT(o.order_id) — counting the joined column (not COUNT(*)) correctly ignores unmatched rows.', reference_sql:'SELECT c.name, COUNT(o.order_id) AS order_count FROM customers c LEFT JOIN orders o ON c.customer_id = o.customer_id GROUP BY c.name', ordered:false, example:{columns:['name','order_count'],rows:[['Alice Johnson',3],['Frank Lopez',0]],note:'2 of 12 rows shown'}},
        ],
      },
      { id:'3_4', number:4, title:'Choosing the Correct Join Condition', focus:'Why the wrong key creates wrong output', target:'4 questions',
        exercises:[
          { id:'3_4_1', title:'The right key isolates the right rows', description:"**Alice Johnson** and **Iris Novak** both live in **New York**. If you joined `customers` to `orders` using `city` instead of `customer_id`, their orders would get mixed together. Using the correct key, find every order placed by **Alice Johnson** — return `name`, `product`, and `order_date`.", hint:"Join ON c.customer_id = o.customer_id, then filter WHERE c.name = 'Alice Johnson'. Joining on city would incorrectly pull in Iris's orders too.", reference_sql:"SELECT c.name, o.product, o.order_date FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE c.name = 'Alice Johnson'", ordered:false, example:{columns:['name','product','order_date'],rows:[['Alice Johnson','Laptop','2024-01-05'],['Alice Johnson','Mouse','2024-01-10']],note:'2 of 3 rows shown'}},
          { id:'3_4_2', title:'Same city, different customer', description:"Now find every order placed by **Iris Novak**, the other New York customer. Her result is completely different from Alice's — proof that `customer_id`, not `city`, is the correct join key.", hint:"Same join, different WHERE value: c.name = 'Iris Novak'.", reference_sql:"SELECT c.name, o.product, o.order_date FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE c.name = 'Iris Novak'", ordered:false, example:{columns:['name','product','order_date'],rows:[['Iris Novak','Speaker','2024-02-01']],note:'1 row total'}},
          { id:'3_4_3', title:'Join on the correct key to filter by tier', description:'Find the `name` of every customer whose `membership_tier` is **Gold**, by joining `customers` to `customer_profiles` on `customer_id`.', hint:'customer_id is the only column that correctly links the two tables — joining on anything else would either error out or silently produce garbage matches.', reference_sql:"SELECT c.name FROM customers c JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.membership_tier = 'Gold'", ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['David Kim']],note:'2 of 4 rows shown'}},
          { id:'3_4_4', title:'Chain two correct join keys', description:'Find `name`, `product`, and `amount` for every order placed by a **Gold**-tier customer. This requires joining `customers` to both `orders` and `customer_profiles`, using `customer_id` as the key for both.', hint:"Two JOINs, each ON c.customer_id = ....customer_id, then WHERE p.membership_tier = 'Gold'.", reference_sql:"SELECT c.name, o.product, o.amount FROM customers c JOIN orders o ON c.customer_id = o.customer_id JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.membership_tier = 'Gold'", ordered:false, example:{columns:['name','product','amount'],rows:[['Alice Johnson','Laptop',1200.0],['Alice Johnson','Mouse',25.0]],note:'2 of 12 rows shown'}},
        ],
      },
      { id:'3_5', number:5, title:'Duplicate-Row Mistakes', focus:'Repeated rows, row inflation, business interpretation', target:'4 questions',
        exercises:[
          { id:'3_5_1', title:'How many rows does one join produce?', description:'**Alice Johnson** has placed 3 orders. Join `customers` to `orders` and count the rows returned for her. Return `row_count`.', hint:'Each matching order produces one row — COUNT(*) after the join, filtered to Alice.', reference_sql:"SELECT COUNT(*) AS row_count FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE c.name = 'Alice Johnson'", ordered:false, example:{columns:['row_count'],rows:[[3]],note:'Single row — matches her 3 orders'}},
          { id:'3_5_2', title:'Joining two "many" tables multiplies rows', description:'Alice also has 2 support tickets. Now join `customers` to **both** `orders` **and** `support_tickets` (both on customer_id) and count the rows for Alice Johnson. It is not 3 — every order gets paired with every ticket.', hint:'3 orders × 2 tickets = every combination becomes its own row. This is the classic JOIN fan-out.', reference_sql:"SELECT COUNT(*) AS row_count FROM customers c JOIN orders o ON c.customer_id = o.customer_id JOIN support_tickets t ON c.customer_id = t.customer_id WHERE c.name = 'Alice Johnson'", ordered:false, example:{columns:['row_count'],rows:[[6]],note:'Single row — 3 orders × 2 tickets, not 3'}},
          { id:'3_5_3', title:'The inflated total this creates', description:'Using that same three-table join for Alice Johnson, sum `amount`. Because each order is duplicated once per ticket, this **overcounts** her real spending. Return it as `inflated_total`.', hint:'Every order row is repeated for each matching ticket, so SUM adds each order amount in twice.', reference_sql:"SELECT SUM(o.amount) AS inflated_total FROM customers c JOIN orders o ON c.customer_id = o.customer_id JOIN support_tickets t ON c.customer_id = t.customer_id WHERE c.name = 'Alice Johnson'", ordered:false, example:{columns:['inflated_total'],rows:[[2630.0]],note:"Single row — double Alice's real total"}},
          { id:'3_5_4', title:'Get the correct totals back', description:'Find the **correct** total amount spent by **Alice Johnson** and **Leo Zhang** — without joining in `support_tickets`, which would inflate the numbers. Return `name` and `total_spent`.', hint:'Only join customers to orders — leave support_tickets out entirely, then GROUP BY name.', reference_sql:"SELECT c.name, SUM(o.amount) AS total_spent FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE c.name IN ('Alice Johnson', 'Leo Zhang') GROUP BY c.name", ordered:false, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['Leo Zhang',445.0]],note:'2 rows total — the real, uninflated totals'}},
        ],
      },
      { id:'3_6', number:6, title:'Mixed Join Practice', focus:'Joins + filters + sorting', target:'5 questions',
        exercises:[
          { id:'3_6_1', title:'Top 3 spenders', description:'Join `customers` to `orders`, compute each customer\'s `total_spent`, and return the **top 3**, highest first.', hint:'GROUP BY c.name, ORDER BY total_spent DESC, LIMIT 3.', reference_sql:'SELECT c.name, SUM(o.amount) AS total_spent FROM customers c JOIN orders o ON c.customer_id = o.customer_id GROUP BY c.name ORDER BY total_spent DESC LIMIT 3', ordered:true, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['David Kim',1010.0]],note:'2 of 3 rows shown'}},
          { id:'3_6_2', title:'Gold-tier orders over 100, biggest first', description:'Join `customers`, `orders`, and `customer_profiles`. Find orders **over 100** placed by **Gold**-tier customers, showing `name`, `product`, and `amount`, sorted from largest to smallest amount.', hint:"Two JOINs, WHERE tier = 'Gold' AND amount > 100, ORDER BY amount DESC.", reference_sql:"SELECT c.name, o.product, o.amount FROM customers c JOIN orders o ON c.customer_id = o.customer_id JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.membership_tier = 'Gold' AND o.amount > 100 ORDER BY o.amount DESC", ordered:true, example:{columns:['name','product','amount'],rows:[['Alice Johnson','Laptop',1200.0],['David Kim','Tablet',600.0]],note:'2 of 7 rows shown'}},
          { id:'3_6_3', title:'Customers with no orders, alphabetically', description:'Using a LEFT JOIN, list the `name` of every customer with **no orders**, sorted alphabetically.', hint:'LEFT JOIN + WHERE o.order_id IS NULL + ORDER BY c.name.', reference_sql:'SELECT c.name FROM customers c LEFT JOIN orders o ON c.customer_id = o.customer_id WHERE o.order_id IS NULL ORDER BY c.name', ordered:true, example:{columns:['name'],rows:[['Frank Lopez'],['Grace Chen']],note:'2 rows total'}},
          { id:'3_6_4', title:'New York orders, per customer', description:'Find every order placed by customers in **New York**, showing `name`, `product`, and `amount`. Sort by customer `name`, then by `amount` from highest to lowest within each customer.', hint:"WHERE c.city = 'New York', then ORDER BY c.name, o.amount DESC.", reference_sql:"SELECT c.name, o.product, o.amount FROM customers c JOIN orders o ON c.customer_id = o.customer_id WHERE c.city = 'New York' ORDER BY c.name, o.amount DESC", ordered:true, example:{columns:['name','product','amount'],rows:[['Alice Johnson','Laptop',1200.0],['Alice Johnson','Webcam',90.0]],note:'2 of 4 rows shown'}},
          { id:'3_6_5', title:'Repeat customers among Gold and Silver tiers', description:'Join `customers`, `orders`, and `customer_profiles`. Among **Gold** or **Silver** tier customers, find those with **2 or more orders over 50**, showing `name`, `order_count`, and `total_spent`, sorted by `total_spent` descending.', hint:"WHERE tier IN ('Gold','Silver') AND amount > 50, GROUP BY name, HAVING COUNT(*) >= 2, ORDER BY total_spent DESC.", reference_sql:"SELECT c.name, COUNT(*) AS order_count, SUM(o.amount) AS total_spent FROM customers c JOIN orders o ON c.customer_id = o.customer_id JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.membership_tier IN ('Gold','Silver') AND o.amount > 50 GROUP BY c.name HAVING COUNT(*) >= 2 ORDER BY total_spent DESC", ordered:true, example:{columns:['name','order_count','total_spent'],rows:[['Alice Johnson',2,1290.0],['David Kim',3,1010.0]],note:'2 of 6 rows shown'}},
        ],
      },
    ],
  },
  {
    id: 'chapter_4', title: 'Chapter 4: Subqueries & CTEs',
    goal: 'Learn to nest one query inside another — with scalar and correlated subqueries, IN/EXISTS filters, and named CTEs — to answer questions a single flat query cannot.',
    focus_tips: [
      'A scalar subquery must return exactly one row and one column — use it anywhere a single value is expected, like WHERE amount > (...).',
      'IN checks membership in a list returned by a subquery; NOT IN excludes it — watch out for NOT IN if the subquery could return NULL.',
      'A correlated subquery references a column from the outer query, so it re-runs once per outer row instead of just once.',
      'EXISTS only checks whether any row matches — it never needs to name specific columns, so SELECT 1 is a common convention.',
      'A CTE (WITH name AS (...)) names a subquery so it can be reused and read top-to-bottom like a series of steps.',
    ],
    schema: CH3_SCHEMA,
    schema_info: {
      tables: [
        { name: 'customers', rows: 12, columns_detail: [
          ['customer_id', 'INTEGER', 'Primary key'],
          ['name',        'TEXT',    'Customer full name'],
          ['email',       'TEXT',    'Contact email'],
          ['city',        'TEXT',    'Home city — not unique per customer'],
          ['signup_date', 'TEXT',    'Date the customer signed up (YYYY-MM-DD)'],
        ]},
        { name: 'customer_profiles', rows: 9, columns_detail: [
          ['customer_id',     'INTEGER', 'Primary key, FK → customers.customer_id (one-to-one, not every customer has one)'],
          ['membership_tier', 'TEXT',    'Bronze / Silver / Gold'],
          ['loyalty_points',  'INTEGER', 'Accumulated loyalty points'],
        ]},
        { name: 'orders', rows: 22, columns_detail: [
          ['order_id',    'INTEGER', 'Primary key'],
          ['customer_id', 'INTEGER', 'FK → customers.customer_id (one-to-many)'],
          ['product',     'TEXT',    'Product name'],
          ['amount',      'REAL',    'Order amount in USD'],
          ['order_date',  'TEXT',    'Date the order was placed (YYYY-MM-DD)'],
        ]},
        { name: 'support_tickets', rows: 5, columns_detail: [
          ['ticket_id',   'INTEGER', 'Primary key'],
          ['customer_id', 'INTEGER', 'FK → customers.customer_id (one-to-many)'],
          ['subject',     'TEXT',    'Ticket subject line'],
          ['status',      'TEXT',    'open / closed'],
        ]},
      ],
      note: 'Same schema as Chapter 3: 12 customers, 9 profiles, 22 orders, 5 support tickets — good for comparing subquery and JOIN approaches to the same questions.',
    },
    levels: [
      { id:'4_1', number:1, title:'Scalar Subqueries', focus:'A subquery that returns one value, used inside a comparison', target:'4 questions',
        exercises:[
          { id:'4_1_1', title:'Orders above the average', description:'Find every order priced **above the average order amount**. Return `product` and `amount`.', hint:'A subquery like (SELECT AVG(amount) FROM orders) returns one number — compare directly against it in a WHERE clause.', reference_sql:'SELECT product, amount FROM orders WHERE amount > (SELECT AVG(amount) FROM orders)', ordered:false, example:{columns:['product','amount'],rows:[['Laptop',1200.0],['Phone',800.0]],note:'2 of 7 rows shown'}},
          { id:'4_1_2', title:'The single most expensive order', description:'Find the order with the **highest amount** in the whole table, without hardcoding the number. Return `product` and `amount`.', hint:'WHERE amount = (SELECT MAX(amount) FROM orders).', reference_sql:'SELECT product, amount FROM orders WHERE amount = (SELECT MAX(amount) FROM orders)', ordered:false, example:{columns:['product','amount'],rows:[['Laptop',1200.0]],note:'1 row total'}},
          { id:'4_1_3', title:'The customer with the most loyalty points', description:'Find the `customer_id` and `loyalty_points` of whichever customer has the **highest loyalty_points** value in `customer_profiles`.', hint:'WHERE loyalty_points = (SELECT MAX(loyalty_points) FROM customer_profiles).', reference_sql:'SELECT customer_id, loyalty_points FROM customer_profiles WHERE loyalty_points = (SELECT MAX(loyalty_points) FROM customer_profiles)', ordered:false, example:{columns:['customer_id','loyalty_points'],rows:[[12,1600]],note:'1 row total'}},
          { id:'4_1_4', title:'Orders below the average', description:'Find every order priced **below the average order amount**. Return `product` and `amount`.', hint:'Same idea as above, just flip the comparison to <.', reference_sql:'SELECT product, amount FROM orders WHERE amount < (SELECT AVG(amount) FROM orders)', ordered:false, example:{columns:['product','amount'],rows:[['Mouse',25.0],['Webcam',90.0]],note:'2 of 15 rows shown'}},
        ],
      },
      { id:'4_2', number:2, title:'Filtering with IN and NOT IN', focus:'A subquery that returns a list of values', target:'4 questions',
        exercises:[
          { id:'4_2_1', title:'Customers who have ordered', description:'Find the `name` of every customer who appears **at least once** in `orders`.', hint:'WHERE customer_id IN (SELECT customer_id FROM orders).', reference_sql:'SELECT name FROM customers WHERE customer_id IN (SELECT customer_id FROM orders)', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['Bob Smith']],note:'2 of 10 rows shown'}},
          { id:'4_2_2', title:'Customers who have never ordered', description:'Find the `name` of every customer who does **not** appear in `orders` at all.', hint:'WHERE customer_id NOT IN (SELECT customer_id FROM orders).', reference_sql:'SELECT name FROM customers WHERE customer_id NOT IN (SELECT customer_id FROM orders)', ordered:false, example:{columns:['name'],rows:[['Frank Lopez'],['Grace Chen']],note:'2 rows total'}},
          { id:'4_2_3', title:'Gold-tier customers, via subquery', description:'Find the `name` of every customer whose `customer_id` shows up in `customer_profiles` with a **Gold** `membership_tier` — without joining the two tables.', hint:"WHERE customer_id IN (SELECT customer_id FROM customer_profiles WHERE membership_tier = 'Gold').", reference_sql:"SELECT name FROM customers WHERE customer_id IN (SELECT customer_id FROM customer_profiles WHERE membership_tier = 'Gold')", ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['David Kim']],note:'2 of 4 rows shown'}},
          { id:'4_2_4', title:'Customers behind a big order', description:'Find the `name` of every customer who has placed at least one order **over 300**.', hint:'WHERE customer_id IN (SELECT customer_id FROM orders WHERE amount > 300).', reference_sql:'SELECT name FROM customers WHERE customer_id IN (SELECT customer_id FROM orders WHERE amount > 300)', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['Bob Smith']],note:'2 of 6 rows shown'}},
        ],
      },
      { id:'4_3', number:3, title:'Correlated Subqueries', focus:'A subquery that re-runs once per outer row', target:'4 questions',
        exercises:[
          { id:'4_3_1', title:'Order count per customer', description:"For every customer, show `name` and their **number of orders**, computed with a subquery that references the outer customer row.", hint:"(SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id) — this runs once per customer, unlike the subqueries you've used so far.", reference_sql:'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id) AS order_count FROM customers c', ordered:false, example:{columns:['name','order_count'],rows:[['Alice Johnson',3],['Bob Smith',2]],note:'2 of 12 rows shown'}},
          { id:'4_3_2', title:'Total spend per customer, with no orders as 0', description:'For every customer, show `name` and `total_spent`. Customers with **no orders** should show `0`, not a blank.', hint:'COALESCE((SELECT SUM(amount) FROM orders o WHERE o.customer_id = c.customer_id), 0) — COALESCE swaps in 0 whenever the subquery returns NULL.', reference_sql:'SELECT name, (SELECT COALESCE(SUM(amount),0) FROM orders o WHERE o.customer_id = c.customer_id) AS total_spent FROM customers c', ordered:false, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['Frank Lopez',0]],note:'2 of 12 rows shown'}},
          { id:'4_3_3', title:'Customers with more than 2 orders', description:'Using a correlated subquery in the WHERE clause, find customers who have placed **more than 2 orders**. Return just `name`.', hint:'WHERE (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id) > 2.', reference_sql:'SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.customer_id) > 2', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['David Kim']],note:'2 of 4 rows shown'}},
          { id:'4_3_4', title:'Biggest order per customer', description:'For every customer, show `name` and their **largest single order amount** as `max_order`. Customers with no orders should show NULL.', hint:'(SELECT MAX(amount) FROM orders o WHERE o.customer_id = c.customer_id) — MAX over an empty set is NULL, which is the correct answer for a customer with no orders.', reference_sql:'SELECT name, (SELECT MAX(amount) FROM orders o WHERE o.customer_id = c.customer_id) AS max_order FROM customers c', ordered:false, example:{columns:['name','max_order'],rows:[['Alice Johnson',1200.0],['Frank Lopez',null]],note:'2 of 12 rows shown'}},
        ],
      },
      { id:'4_4', number:4, title:'EXISTS and NOT EXISTS', focus:'Checking for a match without pulling in extra rows', target:'4 questions',
        exercises:[
          { id:'4_4_1', title:'Customers who have ordered, via EXISTS', description:'Find the `name` of every customer who has placed **at least one order**, using EXISTS instead of IN.', hint:'WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id) — the subquery just needs to prove a matching row exists.', reference_sql:'SELECT name FROM customers c WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id)', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['Bob Smith']],note:'2 of 10 rows shown'}},
          { id:'4_4_2', title:'Customers who have never ordered, via NOT EXISTS', description:'Find the `name` of every customer with **no matching row** in `orders`, using NOT EXISTS.', hint:'WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id).', reference_sql:'SELECT name FROM customers c WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id)', ordered:false, example:{columns:['name'],rows:[['Frank Lopez'],['Grace Chen']],note:'2 rows total'}},
          { id:'4_4_3', title:'Customers with an open ticket', description:'Find the `name` of every customer who has at least one **open** support ticket.', hint:"WHERE EXISTS (SELECT 1 FROM support_tickets t WHERE t.customer_id = c.customer_id AND t.status = 'open').", reference_sql:"SELECT name FROM customers c WHERE EXISTS (SELECT 1 FROM support_tickets t WHERE t.customer_id = c.customer_id AND t.status = 'open')", ordered:false, example:{columns:['name'],rows:[['David Kim'],['Leo Zhang']],note:'2 rows total'}},
          { id:'4_4_4', title:'Has a profile, but never ordered', description:'Find customers who **have a profile** in `customer_profiles` but have **never placed an order** — combine EXISTS and NOT EXISTS in one query.', hint:'One EXISTS against customer_profiles, AND one NOT EXISTS against orders.', reference_sql:'SELECT name FROM customers c WHERE EXISTS (SELECT 1 FROM customer_profiles p WHERE p.customer_id = c.customer_id) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id)', ordered:false, example:{columns:['name'],rows:[['Frank Lopez']],note:'1 row total'}},
        ],
      },
      { id:'4_5', number:5, title:'Common Table Expressions (CTEs)', focus:'Naming a subquery with WITH, and chaining CTEs together', target:'4 questions',
        exercises:[
          { id:'4_5_1', title:'Name a subquery with WITH', description:"Using a CTE that computes each customer's total order amount, find customers whose `total_spent` is **over 500**. Return `name` and `total_spent`.", hint:'WITH customer_totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id), then JOIN customers to it.', reference_sql:'WITH customer_totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id) SELECT c.name, ct.total_spent FROM customers c JOIN customer_totals ct ON c.customer_id = ct.customer_id WHERE ct.total_spent > 500', ordered:false, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['Bob Smith',950.0]],note:'2 of 5 rows shown'}},
          { id:'4_5_2', title:'A CTE with a single value', description:'Using a CTE that computes the overall average order amount, find every order **priced above** it. Return `product` and `amount`.', hint:'WITH avg_order AS (SELECT AVG(amount) AS avg_amount FROM orders), then compare orders.amount to avg_order.avg_amount.', reference_sql:'WITH avg_order AS (SELECT AVG(amount) AS avg_amount FROM orders) SELECT o.product, o.amount FROM orders o, avg_order WHERE o.amount > avg_order.avg_amount', ordered:false, example:{columns:['product','amount'],rows:[['Laptop',1200.0],['Phone',800.0]],note:'2 of 7 rows shown'}},
          { id:'4_5_3', title:'Chain two CTEs together', description:"Build one CTE for each customer's total spend, then a second CTE that filters it to totals **over 500**, then join back to `customers` for their names.", hint:'WITH totals AS (...), top_spenders AS (SELECT customer_id FROM totals WHERE total_spent > 500) SELECT ... — a later CTE can reference an earlier one.', reference_sql:'WITH totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id), top_spenders AS (SELECT customer_id FROM totals WHERE total_spent > 500) SELECT c.name FROM customers c JOIN top_spenders t ON c.customer_id = t.customer_id', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['Bob Smith']],note:'2 of 5 rows shown'}},
          { id:'4_5_4', title:'Customers with multiple tickets', description:'Using a CTE that counts tickets per customer, find customers with **more than 1** support ticket. Return `name` and `ticket_count`.', hint:'WITH ticket_counts AS (SELECT customer_id, COUNT(*) AS ticket_count FROM support_tickets GROUP BY customer_id), then JOIN and filter.', reference_sql:'WITH ticket_counts AS (SELECT customer_id, COUNT(*) AS ticket_count FROM support_tickets GROUP BY customer_id) SELECT c.name, tc.ticket_count FROM customers c JOIN ticket_counts tc ON c.customer_id = tc.customer_id WHERE tc.ticket_count > 1', ordered:false, example:{columns:['name','ticket_count'],rows:[['Alice Johnson',2],['Leo Zhang',2]],note:'2 rows total'}},
        ],
      },
      { id:'4_6', number:6, title:'Mixed Practice', focus:'Combine CTEs, subqueries, and joins with filters and sorting', target:'5 questions',
        exercises:[
          { id:'4_6_1', title:'Top 3 spenders, via CTE', description:"Using a CTE for each customer's total spend, return the **top 3** customers by `total_spent`, highest first.", hint:'WITH totals AS (...), then JOIN, ORDER BY total_spent DESC, LIMIT 3.', reference_sql:'WITH totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id) SELECT c.name, t.total_spent FROM customers c JOIN totals t ON c.customer_id = t.customer_id ORDER BY t.total_spent DESC LIMIT 3', ordered:true, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['David Kim',1010.0]],note:'2 of 3 rows shown'}},
          { id:'4_6_2', title:'Customers active on both fronts', description:'Find customers who have **both** placed an order **and** opened a support ticket — combine two EXISTS checks in one query.', hint:'WHERE EXISTS (...orders...) AND EXISTS (...support_tickets...).', reference_sql:'SELECT name FROM customers c WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.customer_id) AND EXISTS (SELECT 1 FROM support_tickets t WHERE t.customer_id = c.customer_id)', ordered:false, example:{columns:['name'],rows:[['Alice Johnson'],['David Kim'],['Leo Zhang']],note:'3 rows total'}},
          { id:'4_6_3', title:'Big-spending Gold members, sorted', description:'Using a CTE for total spend, find **Gold**-tier customers whose `total_spent` is **over 500**, sorted from highest to lowest.', hint:'CTE for totals, then JOIN to both the totals and customer_profiles, filter on tier and total, ORDER BY total_spent DESC.', reference_sql:"WITH totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id) SELECT c.name, t.total_spent FROM customers c JOIN totals t ON c.customer_id = t.customer_id JOIN customer_profiles p ON c.customer_id = p.customer_id WHERE p.membership_tier = 'Gold' AND t.total_spent > 500 ORDER BY t.total_spent DESC", ordered:true, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['David Kim',1010.0]],note:'2 of 3 rows shown'}},
          { id:'4_6_4', title:'Above-average spenders', description:"Using a CTE for each customer's total spend, find customers whose `total_spent` is **above the average total spend** across all customers who have ordered. Sort from highest to lowest.", hint:'CTE for totals, then a subquery (SELECT AVG(total_spent) FROM totals) as the comparison value.', reference_sql:'WITH totals AS (SELECT customer_id, SUM(amount) AS total_spent FROM orders GROUP BY customer_id) SELECT c.name, t.total_spent FROM customers c JOIN totals t ON c.customer_id = t.customer_id WHERE t.total_spent > (SELECT AVG(total_spent) FROM totals) ORDER BY t.total_spent DESC', ordered:true, example:{columns:['name','total_spent'],rows:[['Alice Johnson',1315.0],['David Kim',1010.0]],note:'2 of 4 rows shown'}},
          { id:'4_6_5', title:'Customers with zero tickets, alphabetically', description:'Using NOT EXISTS, find every customer with **no support tickets at all**, sorted alphabetically by name.', hint:'WHERE NOT EXISTS (SELECT 1 FROM support_tickets t WHERE t.customer_id = c.customer_id), then ORDER BY name.', reference_sql:'SELECT name FROM customers c WHERE NOT EXISTS (SELECT 1 FROM support_tickets t WHERE t.customer_id = c.customer_id) ORDER BY name', ordered:true, example:{columns:['name'],rows:[['Bob Smith'],['Carol Diaz']],note:'2 of 9 rows shown'}},
        ],
      },
    ],
  },
  {
    id: 'chapter_5', title: 'Chapter 5: Window Functions',
    goal: 'Learn to compute running totals, rankings, and row-to-row comparisons without collapsing rows the way GROUP BY does — using OVER(), PARTITION BY, and window frames.',
    focus_tips: [
      'A window function keeps every row, unlike GROUP BY which collapses rows into one per group — OVER() adds a calculated column instead of aggregating rows away.',
      'PARTITION BY resets the calculation for each group, just like GROUP BY does for aggregates, but every original row still comes back.',
      'RANK() leaves gaps after a tie (1,2,2,4); DENSE_RANK() does not (1,2,2,3); ROW_NUMBER() ignores ties entirely and just counts (1,2,3,4).',
      'LAG() and LEAD() look at a neighboring row within the same partition — perfect for month-over-month or day-over-day comparisons.',
      "A window function can't be used directly in WHERE or HAVING — wrap it in a subquery or CTE and filter in the outer query instead.",
    ],
    schema: CH5_SCHEMA,
    schema_info: {
      tables: [
        { name: 'sales_performance', rows: 24, columns_detail: [
          ['record_id',   'INTEGER', 'Primary key'],
          ['salesperson', 'TEXT',    'Sam Rivera / Nina Patel (West), Omar Ali / Priya Shah (East)'],
          ['region',      'TEXT',    'West / East'],
          ['month',       'TEXT',    "Sales month, '2024-01' through '2024-06'"],
          ['revenue',     'REAL',    'Revenue for that salesperson in that month'],
        ]},
      ],
      note: '24 rows — 4 salespeople across 2 regions, 6 consecutive months each (2024-01 to 2024-06).',
    },
    levels: [
      { id:'5_1', number:1, title:'Ranking Basics', focus:'ROW_NUMBER, RANK, and DENSE_RANK', target:'4 questions',
        exercises:[
          { id:'5_1_1', title:'Number every sale', description:'Assign a sequential number to every row in `sales_performance`, ordered by `revenue` from highest to lowest. Return `salesperson`, `month`, `revenue`, and `row_num`.', hint:'ROW_NUMBER() OVER (ORDER BY revenue DESC) AS row_num — every row gets a unique number, even when two revenues tie.', reference_sql:'SELECT salesperson, month, revenue, ROW_NUMBER() OVER (ORDER BY revenue DESC) AS row_num FROM sales_performance ORDER BY row_num', ordered:true, example:{columns:['salesperson','month','revenue','row_num'],rows:[['Omar Ali','2024-06',58000.0,1],['Omar Ali','2024-04',55000.0,2]],note:'2 of 24 rows shown'}},
          { id:'5_1_2', title:'Rank with ties', description:'Rank every row by `revenue` from highest to lowest using RANK(). Three pairs of rows tie on revenue — notice they get the **same** rank, and the rank after a tie **skips ahead**.', hint:'RANK() OVER (ORDER BY revenue DESC) — tied rows share a rank, and the next rank accounts for how many rows tied.', reference_sql:'SELECT salesperson, month, revenue, RANK() OVER (ORDER BY revenue DESC) AS rnk FROM sales_performance ORDER BY revenue DESC, salesperson', ordered:true, example:{columns:['salesperson','month','revenue','rnk'],rows:[['Nina Patel','2024-05',31000.0,14],['Sam Rivera','2024-03',31000.0,14]],note:'2 of 24 rows shown — a tied pair'}},
          { id:'5_1_3', title:'Rank without gaps', description:'Now rank the same rows using DENSE_RANK(). Compare it to RANK() — after a tie, DENSE_RANK() does **not** skip a number.', hint:'DENSE_RANK() OVER (ORDER BY revenue DESC).', reference_sql:'SELECT salesperson, month, revenue, DENSE_RANK() OVER (ORDER BY revenue DESC) AS drnk FROM sales_performance ORDER BY revenue DESC, salesperson', ordered:true, example:{columns:['salesperson','month','revenue','drnk'],rows:[['Nina Patel','2024-05',31000.0,14],['Sam Rivera','2024-03',31000.0,14]],note:'2 of 24 rows shown — same tie, no gap follows'}},
          { id:'5_1_4', title:'Top 5 sales, company-wide', description:"Find the **5 highest-revenue** rows in the whole table. Since a window function can't go in WHERE directly, compute the rank in a CTE first, then filter in the outer query. Return `salesperson`, `month`, `revenue`, and `rnk`.", hint:'WITH ranked AS (SELECT ..., RANK() OVER (ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT ... FROM ranked WHERE rnk <= 5.', reference_sql:'WITH ranked AS (SELECT salesperson, month, revenue, RANK() OVER (ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT salesperson, month, revenue, rnk FROM ranked WHERE rnk <= 5 ORDER BY rnk, salesperson', ordered:true, example:{columns:['salesperson','month','revenue','rnk'],rows:[['Omar Ali','2024-06',58000.0,1],['Omar Ali','2024-04',55000.0,2]],note:'2 of 5 rows shown'}},
        ],
      },
      { id:'5_2', number:2, title:'Partitioned Rankings', focus:'PARTITION BY restarts the ranking for each group', target:'4 questions',
        exercises:[
          { id:'5_2_1', title:"Rank each salesperson's own months", description:"For every row, rank a salesperson's own months by `revenue`, restarting at 1 for each salesperson. Return `salesperson`, `month`, `revenue`, and `rnk`.", hint:'RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) — the ranking restarts every time salesperson changes.', reference_sql:'SELECT salesperson, month, revenue, RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) AS rnk FROM sales_performance ORDER BY salesperson, rnk', ordered:true, example:{columns:['salesperson','month','revenue','rnk'],rows:[['Nina Patel','2024-06',34000.0,1],['Nina Patel','2024-03',33000.0,2]],note:'2 of 24 rows shown'}},
          { id:'5_2_2', title:'Rank within each region', description:'Rank every row by `revenue` within its own `region`, using DENSE_RANK(). Return `salesperson`, `region`, `revenue`, and `drnk`.', hint:'DENSE_RANK() OVER (PARTITION BY region ORDER BY revenue DESC).', reference_sql:'SELECT salesperson, region, revenue, DENSE_RANK() OVER (PARTITION BY region ORDER BY revenue DESC) AS drnk FROM sales_performance ORDER BY region, drnk, salesperson', ordered:true, example:{columns:['salesperson','region','revenue','drnk'],rows:[['Omar Ali','East',58000.0,1],['Omar Ali','East',55000.0,2]],note:'2 of 24 rows shown'}},
          { id:'5_2_3', title:"Each salesperson's single best month", description:"Using a CTE that ranks each salesperson's months by revenue, find just their **best** month (rank 1). Return `salesperson`, `month`, and `revenue`.", hint:'RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) inside a CTE, then WHERE rnk = 1 in the outer query.', reference_sql:'WITH ranked AS (SELECT salesperson, month, revenue, RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT salesperson, month, revenue FROM ranked WHERE rnk = 1 ORDER BY salesperson', ordered:true, example:{columns:['salesperson','month','revenue'],rows:[['Nina Patel','2024-06',34000.0],['Omar Ali','2024-06',58000.0]],note:'2 of 4 rows shown'}},
          { id:'5_2_4', title:'Top 2 performers per region', description:'Using a CTE that ranks rows by `revenue` within each `region`, find the **top 2** rows per region. Return `salesperson`, `region`, `month`, `revenue`, and `rnk`.', hint:'RANK() OVER (PARTITION BY region ORDER BY revenue DESC), then WHERE rnk <= 2.', reference_sql:'WITH ranked AS (SELECT salesperson, region, month, revenue, RANK() OVER (PARTITION BY region ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT salesperson, region, month, revenue, rnk FROM ranked WHERE rnk <= 2 ORDER BY region, rnk, salesperson', ordered:true, example:{columns:['salesperson','region','month','revenue','rnk'],rows:[['Omar Ali','East','2024-06',58000.0,1],['Omar Ali','East','2024-04',55000.0,2]],note:'2 of 4 rows shown'}},
        ],
      },
      { id:'5_3', number:3, title:'Looking Around: LAG and LEAD', focus:'Comparing a row to the one before or after it', target:'4 questions',
        exercises:[
          { id:'5_3_1', title:"Previous month's revenue", description:"For every row, show the same salesperson's **previous month's** revenue alongside the current one. Return `salesperson`, `month`, `revenue`, and `prev_revenue`.", hint:'LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) — the first month for each salesperson has no previous row, so prev_revenue is NULL there.', reference_sql:'SELECT salesperson, month, revenue, LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS prev_revenue FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','prev_revenue'],rows:[['Nina Patel','2024-01',28000.0,null],['Nina Patel','2024-02',30000.0,28000.0]],note:'2 of 24 rows shown'}},
          { id:'5_3_2', title:"Next month's revenue", description:"For every row, show the same salesperson's **next month's** revenue. Return `salesperson`, `month`, `revenue`, and `next_revenue`.", hint:'LEAD(revenue) OVER (PARTITION BY salesperson ORDER BY month) — the last month for each salesperson has no next row, so it is NULL there.', reference_sql:'SELECT salesperson, month, revenue, LEAD(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS next_revenue FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','next_revenue'],rows:[['Nina Patel','2024-01',28000.0,30000.0],['Nina Patel','2024-02',30000.0,33000.0]],note:'2 of 24 rows shown'}},
          { id:'5_3_3', title:'Month-over-month change', description:'For every row, compute how much `revenue` changed compared to the **previous month** for that salesperson. Return `salesperson`, `month`, `revenue`, and `change`.', hint:'revenue - LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS change.', reference_sql:'SELECT salesperson, month, revenue, revenue - LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS change FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','change'],rows:[['Nina Patel','2024-01',28000.0,null],['Nina Patel','2024-02',30000.0,2000.0]],note:'2 of 24 rows shown'}},
          { id:'5_3_4', title:'Find the months revenue dropped', description:'Using a CTE for the month-over-month change, find every row where revenue **dropped** compared to the previous month.', hint:"Compute the change in a CTE, then WHERE change < 0 in the outer query — a window function result can't be filtered directly in the same SELECT.", reference_sql:'WITH changes AS (SELECT salesperson, month, revenue, revenue - LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS change FROM sales_performance) SELECT salesperson, month, revenue, change FROM changes WHERE change < 0 ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','change'],rows:[['Nina Patel','2024-04',29000.0,-4000.0],['Omar Ali','2024-02',48000.0,-2000.0]],note:'2 of 6 rows shown'}},
        ],
      },
      { id:'5_4', number:4, title:'Running Totals and Moving Averages', focus:'Aggregating over a window of rows instead of the whole group', target:'4 questions',
        exercises:[
          { id:'5_4_1', title:'Running total per salesperson', description:"For every row, show the salesperson's **cumulative revenue so far**, month by month. Return `salesperson`, `month`, `revenue`, and `running_total`.", hint:'SUM(revenue) OVER (PARTITION BY salesperson ORDER BY month) — with ORDER BY inside OVER(), the default frame is "everything up to and including this row."', reference_sql:'SELECT salesperson, month, revenue, SUM(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS running_total FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','running_total'],rows:[['Nina Patel','2024-01',28000.0,28000.0],['Nina Patel','2024-02',30000.0,58000.0]],note:'2 of 24 rows shown'}},
          { id:'5_4_2', title:'Running total company-wide', description:'Show the **cumulative revenue across all salespeople combined**, ordered by month (and by salesperson within a month to break ties). Return `month`, `salesperson`, `revenue`, and `running_total`.', hint:'SUM(revenue) OVER (ORDER BY month, salesperson) — no PARTITION BY this time, so the running total spans every row.', reference_sql:'SELECT month, salesperson, revenue, SUM(revenue) OVER (ORDER BY month, salesperson) AS running_total FROM sales_performance ORDER BY month, salesperson', ordered:true, example:{columns:['month','salesperson','revenue','running_total'],rows:[['2024-01','Nina Patel',28000.0,28000.0],['2024-01','Omar Ali',50000.0,78000.0]],note:'2 of 24 rows shown'}},
          { id:'5_4_3', title:'3-month moving average', description:'For every row, compute the average `revenue` over the **current month and the 2 before it** (or fewer, near the start), per salesperson. Return `salesperson`, `month`, `revenue`, and `moving_avg_3mo`.', hint:'AVG(revenue) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN 2 PRECEDING AND CURRENT ROW).', reference_sql:'SELECT salesperson, month, revenue, AVG(revenue) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS moving_avg_3mo FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','moving_avg_3mo'],rows:[['Nina Patel','2024-01',28000.0,28000.0],['Nina Patel','2024-02',30000.0,29000.0]],note:'2 of 24 rows shown'}},
          { id:'5_4_4', title:'Below their own average so far', description:"For every row, compute the salesperson's **average revenue up to and including that month**, then find rows where the actual `revenue` fell **below** that running average.", hint:'Compute avg_so_far with AVG(...) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) in a CTE, then filter WHERE revenue < avg_so_far.', reference_sql:'WITH avgs AS (SELECT salesperson, month, revenue, AVG(revenue) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS avg_so_far FROM sales_performance) SELECT salesperson, month, revenue, avg_so_far FROM avgs WHERE revenue < avg_so_far ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','avg_so_far'],rows:[['Nina Patel','2024-04',29000.0,30000.0],['Omar Ali','2024-02',48000.0,49000.0]],note:'2 of 3 rows shown'}},
        ],
      },
      { id:'5_5', number:5, title:'FIRST_VALUE, LAST_VALUE, and NTILE', focus:"Pulling a specific row's value into every row of its group", target:'4 questions',
        exercises:[
          { id:'5_5_1', title:"Each salesperson's first month on record", description:"For every row, show the salesperson's **very first month's** revenue alongside the current row. Return `salesperson`, `month`, `revenue`, and `first_month_revenue`.", hint:'FIRST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month).', reference_sql:'SELECT salesperson, month, revenue, FIRST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS first_month_revenue FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','first_month_revenue'],rows:[['Nina Patel','2024-01',28000.0,28000.0],['Nina Patel','2024-02',30000.0,28000.0]],note:'2 of 24 rows shown'}},
          { id:'5_5_2', title:"Each salesperson's latest month on record", description:"For every row, show the salesperson's **most recent** month's revenue alongside the current row. Return `salesperson`, `month`, `revenue`, and `latest_revenue`.", hint:'LAST_VALUE needs the full partition in its frame: LAST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING).', reference_sql:'SELECT salesperson, month, revenue, LAST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS latest_revenue FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','latest_revenue'],rows:[['Nina Patel','2024-01',28000.0,34000.0],['Nina Patel','2024-02',30000.0,34000.0]],note:'2 of 24 rows shown'}},
          { id:'5_5_3', title:'Split into performance tiers', description:'Divide all 24 rows into **4 equal tiers** by `revenue`, from highest to lowest. Return `salesperson`, `month`, `revenue`, and `tier`.', hint:'NTILE(4) OVER (ORDER BY revenue DESC) — with 24 rows and 4 tiers, each tier gets exactly 6 rows.', reference_sql:'SELECT salesperson, month, revenue, NTILE(4) OVER (ORDER BY revenue DESC) AS tier FROM sales_performance ORDER BY revenue DESC, salesperson', ordered:true, example:{columns:['salesperson','month','revenue','tier'],rows:[['Omar Ali','2024-06',58000.0,1],['Omar Ali','2024-04',55000.0,1]],note:'2 of 24 rows shown'}},
          { id:'5_5_4', title:"Growth since their first month", description:"For every row, compute how much higher (or lower) `revenue` is compared to that salesperson's **first month on record**. Return `salesperson`, `month`, `revenue`, and `growth_since_first`.", hint:'revenue - FIRST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS growth_since_first.', reference_sql:'SELECT salesperson, month, revenue, revenue - FIRST_VALUE(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS growth_since_first FROM sales_performance ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','growth_since_first'],rows:[['Nina Patel','2024-01',28000.0,0.0],['Nina Patel','2024-02',30000.0,2000.0]],note:'2 of 24 rows shown'}},
        ],
      },
      { id:'5_6', number:6, title:'Mixed Window Function Practice', focus:'Combine ranking, partitioning, LAG/LEAD, and running totals with filters and sorting', target:'5 questions',
        exercises:[
          { id:'5_6_1', title:'The single best month per region', description:'Using a CTE that ranks rows by `revenue` within each `region`, find the **single top row** (rank 1) for each region. Return `salesperson`, `region`, `month`, and `revenue`.', hint:'RANK() OVER (PARTITION BY region ORDER BY revenue DESC) inside a CTE, then WHERE rnk = 1.', reference_sql:'WITH ranked AS (SELECT salesperson, region, month, revenue, RANK() OVER (PARTITION BY region ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT salesperson, region, month, revenue FROM ranked WHERE rnk = 1 ORDER BY region', ordered:true, example:{columns:['salesperson','region','month','revenue'],rows:[['Omar Ali','East','2024-06',58000.0],['Sam Rivera','West','2024-06',45000.0]],note:'2 rows total'}},
          { id:'5_6_2', title:'Months with revenue growth', description:'Using a CTE for month-over-month change, find every row where revenue **increased** from the previous month.', hint:'Same change calculation as before, just flip the filter to WHERE change > 0.', reference_sql:'WITH changes AS (SELECT salesperson, month, revenue, revenue - LAG(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS change FROM sales_performance) SELECT salesperson, month, revenue FROM changes WHERE change > 0 ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue'],rows:[['Nina Patel','2024-02',30000.0],['Nina Patel','2024-03',33000.0]],note:'2 of 14 rows shown'}},
          { id:'5_6_3', title:'Past the 150,000 running total', description:"Using a CTE for each salesperson's running total, find every row where the **cumulative revenue** has passed **150,000**. Return `salesperson`, `month`, `revenue`, and `running_total`.", hint:'SUM(revenue) OVER (PARTITION BY salesperson ORDER BY month) in a CTE, then WHERE running_total > 150000.', reference_sql:'WITH totals AS (SELECT salesperson, month, revenue, SUM(revenue) OVER (PARTITION BY salesperson ORDER BY month) AS running_total FROM sales_performance) SELECT salesperson, month, revenue, running_total FROM totals WHERE running_total > 150000 ORDER BY salesperson, month', ordered:true, example:{columns:['salesperson','month','revenue','running_total'],rows:[['Nina Patel','2024-05',31000.0,151000.0],['Nina Patel','2024-06',34000.0,185000.0]],note:'2 of 8 rows shown'}},
          { id:'5_6_4', title:'Top-tier rows in the East region', description:"Using NTILE(4) to split all rows into performance tiers company-wide, find rows that are **both** in the **top tier** and in the **East** region.", hint:"Compute the tier in a CTE first, then filter WHERE tier = 1 AND region = 'East' in the outer query.", reference_sql:"WITH tiers AS (SELECT salesperson, region, month, revenue, NTILE(4) OVER (ORDER BY revenue DESC) AS tier FROM sales_performance) SELECT salesperson, region, month, revenue FROM tiers WHERE tier = 1 AND region = 'East' ORDER BY revenue DESC", ordered:true, example:{columns:['salesperson','region','month','revenue'],rows:[['Omar Ali','East','2024-06',58000.0],['Omar Ali','East','2024-04',55000.0]],note:'2 of 6 rows shown'}},
          { id:'5_6_5', title:"Every salesperson's best month, ranked", description:'Using a CTE that ranks each salesperson\'s own months by revenue, pull out just their best month (rank 1), then sort all four **best months** from highest revenue to lowest.', hint:'RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) in a CTE, WHERE rnk = 1, then ORDER BY revenue DESC in the outer query.', reference_sql:'WITH ranked AS (SELECT salesperson, region, month, revenue, RANK() OVER (PARTITION BY salesperson ORDER BY revenue DESC) AS rnk FROM sales_performance) SELECT salesperson, region, month, revenue FROM ranked WHERE rnk = 1 ORDER BY revenue DESC', ordered:true, example:{columns:['salesperson','region','month','revenue'],rows:[['Omar Ali','East','2024-06',58000.0],['Sam Rivera','West','2024-06',45000.0]],note:'2 of 4 rows shown'}},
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
      records.forEach(r => ins.run(...origCols.map(c => r[c] ?? null)));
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

  let db;
  try {
    db = new Database(dp, { readOnly: true });
    let plan = [], sample = { columns:[], rows:[] };

    if (explainMode === 'query_plan') {
      // EXPLAIN QUERY PLAN can fail even for a valid query in rare edge cases —
      // don't let that hide the real error, which the actual data query below will raise.
      try { plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => ({ detail: r.detail || JSON.stringify(r) })); } catch {}
      const limited = /\blimit\b/i.test(sql) ? sql : `${sql} LIMIT 50`;
      const rows = db.prepare(limited).all();
      const cols = rows.length ? Object.keys(rows[0]) : [];
      sample = { columns: cols, rows: rows.map(r => cols.map(c => r[c])) };
    } else {
      const rows = db.prepare(sql).all().slice(0, 1000);
      const cols = rows.length ? Object.keys(rows[0]) : [];
      sample = { columns: cols, rows: rows.map(r => cols.map(c => r[c])) };
    }
    res.json({ plan, sample });
  } catch (e) {
    res.status(500).json({ detail: e.message });
  } finally {
    if (db) try { db.close(); } catch {}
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
  const userSqlLower = user_sql?.trim().toLowerCase() || '';
  if (!userSqlLower.startsWith('select') && !userSqlLower.startsWith('with'))
    return res.json({ correct: false, message: 'Only SELECT (or WITH ... SELECT) queries are allowed here.', error: true });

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

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent';

function buildExerciseContextPrompt(raw) {
  if (!raw) return '';
  let ctx;
  try { ctx = JSON.parse(raw); } catch { return ''; }
  if (!ctx || !ctx.exerciseTitle) return '';

  const tables = (ctx.tables || []).map(t => `${t.name}(${(t.columns || []).join(', ')})`).join('; ');
  return '\n\nThe student currently has this SQL Practice Lab exercise open. Use it as context when their ' +
    'question seems related (e.g. "how do I solve this?", "what\'s wrong with my query?", or bare doubts with ' +
    'no query pasted in) — but don\'t assume every message is about it. ' +
    `\nChapter: ${ctx.chapterTitle || ''}` +
    `\nLevel: ${ctx.levelTitle || ''}` +
    `\nExercise: ${ctx.exerciseTitle}` +
    `\nDescription: ${ctx.description || ''}` +
    (ctx.hint ? `\nHint already shown to them in the UI: ${ctx.hint}` : '') +
    (tables ? `\nAvailable tables: ${tables}` : '') +
    '\nGuide them toward the answer — explain the relevant concept, point out what\'s missing or wrong, and give ' +
    'a small illustrative example if useful — rather than immediately handing over a complete copy-paste solution ' +
    'to their exact exercise, unless they explicitly insist. You are not given the official reference answer, so ' +
    'never claim to know "the" exact expected query — reason it out from the schema and description like a tutor would.';
}

app.post('/api/chat', upload.none(), async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY || '';
  if (!apiKey) return res.json({ reply: '⚠️ GEMINI_API_KEY is not set in Vercel environment variables.', error: true });

  const message = req.body.message || '';
  let history = [];
  try { history = JSON.parse(req.body.history || '[]'); } catch {}

  const systemText = CHAT_SYSTEM + buildExerciseContextPrompt(req.body.exercise_context);

  const contents = [
    ...history.filter(h => h.role && h.text).map(h => ({ role: h.role, parts: [{ text: h.text }] })),
    { role: 'user', parts: [{ text: message }] },
  ];

  try {
    const resp = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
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
