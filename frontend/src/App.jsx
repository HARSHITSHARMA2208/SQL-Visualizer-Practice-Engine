import React, { useState, useRef, useEffect } from 'react'
import * as d3 from 'd3'
import './styles.css'
import PracticePage from './Practice.jsx'
import SqlEditor from './SqlEditor.jsx'
import ChatBot from './ChatBot.jsx'
import { AuthProvider, useAuth } from './AuthContext.jsx'
import AuthModal from './AuthModal.jsx'
import { supabase } from './supabase.js'
import { ThemeProvider, useTheme } from './ThemeContext.jsx'

// Neutral palette for the D3-rendered join graph — brand/status accent colors
// (gold, teal, green, violet) stay the same across themes; only surfaces/muted
// text swap between dark and light variants.
const ERD_PALETTE = {
  dark: {
    dot: '#1e2226',
    cardFill: '#141618', cteCardFill: '#091412', sqCardFill: '#12100a', resultCardFill: '#0a1210',
    tableNameText: '#e8dcc8', cteNameText: '#6ee8d8', aliasText: '#484e5c',
    borderDefault: '#3c4050',
    connectorDefault: '#252a32',
    extraBadgeFill: '#1e2226', extraBadgeStroke: '#353a44', extraBadgeText: '#555a68',
    joinCardFill: '#0b0e15', joinCardStroke: '#28304a', joinAccentBar: '#1e2d4a',
    joinHeaderText: '#c8bca8', joinOnText: '#3c4560', joinDivider: '#1e2530',
    joinSectionLabel: '#2e3f60', joinColText: '#7888a8', joinMoreText: '#334060',
    neutralDot: '#2e3650',
    ctePillFill: '#091412', sqPillFill: '#100e06', selectPillFill: '#080f0b',
    cteAccentFill: '#1a3a38', sqAccentFill: '#2a2210', selectAccentFill: '#0e2a1e',
    sqPreviewText: '#7a6a3a',
  },
  light: {
    dot: '#d7dadf',
    cardFill: '#f2f3f4', cteCardFill: '#e8f5f2', sqCardFill: '#f7f0e2', resultCardFill: '#e6f5ee',
    tableNameText: '#2c261c', cteNameText: '#0f8a7a', aliasText: '#8790a0',
    borderDefault: '#c9cddb',
    connectorDefault: '#c7cdd6',
    extraBadgeFill: '#e2e5ea', extraBadgeStroke: '#c7cdd6', extraBadgeText: '#7c8494',
    joinCardFill: '#eef1f5', joinCardStroke: '#c9d2e0', joinAccentBar: '#c3ccdd',
    joinHeaderText: '#42403a', joinOnText: '#8890a5', joinDivider: '#d7dbe3',
    joinSectionLabel: '#9099b0', joinColText: '#5c6478', joinMoreText: '#a3aabe',
    neutralDot: '#c3cad9',
    ctePillFill: '#e8f5f2', sqPillFill: '#f7f0e2', selectPillFill: '#e6f5ee',
    cteAccentFill: '#bfe6de', sqAccentFill: '#f0dfb8', selectAccentFill: '#bfe6cf',
    sqPreviewText: '#7a6435',
  },
}

const API = ''

// Maps each SQL clause type to a color token used in CSS class names
const STAGE_COLOR = {
  'FROM': 'blue',
  'JOIN': 'blue', 'LEFT JOIN': 'blue', 'RIGHT JOIN': 'blue',
  'INNER JOIN': 'blue', 'FULL JOIN': 'blue', 'CROSS JOIN': 'blue',
  'WHERE': 'amber',
  'HAVING': 'amber',
  'GROUP BY': 'violet',
  'SELECT': 'green',
  'ORDER BY': 'gray',
  'LIMIT': 'gray',
  'WINDOW': 'teal',
}

function stageColor(type) {
  return STAGE_COLOR[type] || 'gray'
}

// ── Sample queries ────────────────────────────────────────────────────

const SAMPLE_QUERIES = [
  {
    title: 'Customer Sales Ranking',
    desc: 'CTE + Window RANK + correlated subquery in WHERE',
    sql: `WITH customer_sales AS (
  SELECT
    c.customer_id,
    c.customer_name,
    c.city,
    SUM(o.amount)  AS total_spent
  FROM customers c
  JOIN orders o ON c.customer_id = o.customer_id
  GROUP BY c.customer_id, c.customer_name, c.city
)
SELECT
  customer_id,
  customer_name,
  city,
  total_spent,
  RANK() OVER (PARTITION BY city ORDER BY total_spent DESC) AS city_rank
FROM customer_sales cs
WHERE total_spent > (
  SELECT AVG(total_spent)
  FROM customer_sales c2
  WHERE c2.city = cs.city
)
ORDER BY city, city_rank`,
  },
  {
    title: 'Top Performers by Department',
    desc: 'Two CTEs + JOIN + Window RANK + subquery filter',
    sql: `WITH dept_avg AS (
  SELECT
    department_id,
    AVG(salary) AS avg_salary
  FROM employees
  GROUP BY department_id
),
top_performers AS (
  SELECT
    e.employee_id,
    e.name,
    e.department_id,
    e.salary,
    d.avg_salary,
    RANK() OVER (PARTITION BY e.department_id ORDER BY e.salary DESC) AS dept_rank
  FROM employees e
  JOIN dept_avg d ON e.department_id = d.department_id
  WHERE e.salary > d.avg_salary
)
SELECT
  tp.name,
  tp.salary,
  tp.dept_rank,
  dep.department_name
FROM top_performers tp
JOIN departments dep ON tp.department_id = dep.department_id
WHERE tp.dept_rank <= 3
ORDER BY dep.department_name, tp.dept_rank`,
  },
  {
    title: 'Monthly Product Revenue Share',
    desc: 'Two CTEs + 3-table JOIN + ROW_NUMBER + percentage calc',
    sql: `WITH monthly_revenue AS (
  SELECT
    p.product_id,
    p.product_name,
    p.category,
    strftime('%Y-%m', o.order_date) AS month,
    SUM(oi.quantity * oi.unit_price)  AS revenue
  FROM products p
  JOIN order_items oi ON p.product_id  = oi.product_id
  JOIN orders     o  ON oi.order_id    = o.order_id
  GROUP BY p.product_id, p.product_name, p.category, month
),
category_totals AS (
  SELECT
    category,
    month,
    SUM(revenue) AS cat_revenue
  FROM monthly_revenue
  GROUP BY category, month
)
SELECT
  mr.product_name,
  mr.category,
  mr.month,
  mr.revenue,
  ct.cat_revenue                                            AS category_total,
  ROUND(mr.revenue * 100.0 / ct.cat_revenue, 1)            AS pct_of_category,
  ROW_NUMBER() OVER (PARTITION BY mr.category, mr.month
                     ORDER BY mr.revenue DESC)              AS rank_in_cat
FROM monthly_revenue mr
JOIN category_totals ct
  ON mr.category = ct.category AND mr.month = ct.month
WHERE mr.revenue > (
  SELECT AVG(revenue)
  FROM monthly_revenue
  WHERE category = mr.category
)
ORDER BY mr.category, mr.month, mr.revenue DESC`,
  },
  {
    title: 'Order Cohort Retention',
    desc: 'CTE + self-JOIN + Window LAG + date diff analysis',
    sql: `WITH order_gaps AS (
  SELECT
    customer_id,
    order_date,
    LAG(order_date) OVER (PARTITION BY customer_id ORDER BY order_date) AS prev_order,
    julianday(order_date) -
      julianday(LAG(order_date) OVER (
        PARTITION BY customer_id ORDER BY order_date
      ))                                                   AS days_since_last
  FROM orders
),
cohort_summary AS (
  SELECT
    customer_id,
    COUNT(*)                  AS total_orders,
    AVG(days_since_last)      AS avg_days_between,
    MIN(days_since_last)      AS min_gap,
    MAX(days_since_last)      AS max_gap
  FROM order_gaps
  WHERE days_since_last IS NOT NULL
  GROUP BY customer_id
)
SELECT
  c.customer_name,
  c.city,
  cs.total_orders,
  ROUND(cs.avg_days_between, 1) AS avg_gap_days,
  cs.min_gap,
  cs.max_gap,
  CASE
    WHEN cs.avg_days_between < 30  THEN 'Frequent'
    WHEN cs.avg_days_between < 90  THEN 'Regular'
    ELSE 'Occasional'
  END                           AS buying_pattern
FROM cohort_summary cs
JOIN customers c ON cs.customer_id = c.customer_id
WHERE cs.total_orders > 1
ORDER BY cs.avg_days_between`,
  },
]

// ── Root ──────────────────────────────────────────────────────────────

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <AppInner />
      </AuthProvider>
    </ThemeProvider>
  )
}

function AppInner() {
  const { user } = useAuth()
  const { theme, toggleTheme } = useTheme()
  const [showAuth, setShowAuth] = useState(false)
  const [appMode, setAppMode] = useState('visualizer')   // 'visualizer' | 'practice'
  const [exerciseContext, setExerciseContext] = useState(null)  // active SQL Lab exercise, for chatbot context
  const [leftWidth, setLeftWidth] = useState(340)
  const [rightWidth, setRightWidth] = useState(260)
  const [editorFontSize, setEditorFontSize] = useState(12)
  const dragRef = useRef(null)
  const [sql, setSql] = useState(
    'SELECT c.customer_name, SUM(o.amount)\nFROM customers c\nJOIN orders o ON c.customer_id = o.customer_id\nGROUP BY c.customer_name'
  )
  const [stages, setStages] = useState([])
  const [aggs, setAggs] = useState([])
  const [parseGraph, setParseGraph] = useState(null)
  const [complexity, setComplexity] = useState(null)
  const [uploadedTables, setUploadedTables] = useState([])
  const [relations, setRelations] = useState([])
  const [executeResult, setExecuteResult] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [highlightIdx, setHighlightIdx] = useState(-1)
  const [ctePipelineHighlight, setCtePipelineHighlight] = useState(null) // { ci, si }
  const [animating, setAnimating] = useState(false)
  const [centerView, setCenterView] = useState('pipeline')
  const [parsing, setParsing] = useState(false)
  const [selectedTable, setSelectedTable] = useState(null)
  const [ctes, setCtes] = useState([])
  const [windows, setWindows] = useState([])
  const [performance, setPerformance] = useState([])
  const [showSamples, setShowSamples] = useState(false)
  const [inferredCols, setInferredCols] = useState({})

  const parseTimeout = useRef(null)
  const sessionRef = useRef(null)
  const stagesRef = useRef([])  // always-current stages for handleExecute closure
  const ctesRef   = useRef([])

  // Keep refs in sync with state
  stagesRef.current = stages
  ctesRef.current   = ctes

  // ── Session ────────────────────────────────────────────────────────

  async function getOrCreateSession() {
    if (sessionRef.current) return sessionRef.current
    const res = await fetch(`${API}/api/session`, { method: 'POST' })
    const { session_id } = await res.json()
    sessionRef.current = session_id
    return session_id
  }

  // ── SQL editor ─────────────────────────────────────────────────────

  function handleSqlChange(val) {
    setSql(val)
    clearTimeout(parseTimeout.current)
    parseTimeout.current = setTimeout(() => triggerParse(val, { silent: true }), 400)
  }

  // ── Parse ──────────────────────────────────────────────────────────

  async function triggerParse(sqlText, { silent = false } = {}) {
    if (!sqlText.trim()) {
      setStages([])
      setAggs([])
      setCtes([])
      setWindows([])
      setPerformance([])
      setParseGraph(null)
      setComplexity(null)
      setError(null)
      setParsing(false)
      return
    }
    setError(null)
    setParsing(true)
    try {
      const sessionId = await getOrCreateSession()
      const fd = new FormData()
      fd.append('sql', sqlText)
      fd.append('session_id', sessionId)
      const [parseRes, complexRes] = await Promise.all([
        fetch(`${API}/api/parse`, { method: 'POST', body: fd }),
        fetch(`${API}/api/complexity`, { method: 'POST', body: fd }),
      ])
      const parseData = await parseRes.json()
      const complexData = await complexRes.json()
      if (parseData.error) {
        // While the user is still typing, an incomplete/invalid statement is
        // expected — don't flash a scary error banner for every keystroke,
        // and keep showing the last successfully-parsed pipeline/ERD rather
        // than wiping them (e.g. "SELECT * FROM" mid-typing shouldn't erase
        // the SELECT stage that "SELECT *" alone already showed).
        // Explicit Parse-button clicks (silent: false) still surface the error.
        if (!silent) setError(parseData.error)
        return
      }
      setStages(parseData.stages || [])
      setAggs(parseData.aggs || [])
      setCtes(parseData.ctes || [])
      setWindows(parseData.windows || [])
      setPerformance(parseData.performance || [])
      setParseGraph(parseData.graph || null)
      setInferredCols(parseData.inferred_columns || {})
      setComplexity(complexData)
    } catch (err) {
      if (!silent) setError(err.message)
    } finally {
      setParsing(false)
    }
  }

  // Parse on first mount so the default query shows up immediately
  useEffect(() => { triggerParse(sql) }, [])

  // ── Animation ──────────────────────────────────────────────────────

  async function animateStages(stagesToRun, ctesData) {
    setAnimating(true)

    // 1. Animate each CTE's stages first (they execute before the outer query)
    for (let ci = 0; ci < (ctesData || []).length; ci++) {
      const cteStages = ctesData[ci].stages || []
      for (let si = 0; si < cteStages.length; si++) {
        setCtePipelineHighlight({ ci, si })
        await new Promise(r => setTimeout(r, 650))
      }
      setCtePipelineHighlight(null)
      await new Promise(r => setTimeout(r, 180)) // brief pause between CTEs
    }

    // 2. Then animate the outer query stages
    for (let i = 0; i < (stagesToRun || []).length; i++) {
      setHighlightIdx(i)
      await new Promise(r => setTimeout(r, 750))
    }
    setHighlightIdx(-1)
    setAnimating(false)
  }

  // ── Execute ────────────────────────────────────────────────────────

  async function handleExecute() {
    setError(null)
    setLoading(true)
    setExecuteResult(null)
    const currentStages = stagesRef.current

    try {
      const sessionId = await getOrCreateSession()
      const fd = new FormData()
      fd.append('sql', sql)
      fd.append('session_id', sessionId)
      fd.append('explainMode', 'query_plan')

      // Run animation in background — don't block the API call
      animateStages(currentStages, ctesRef.current)

      const data = await fetch(`${API}/api/execute`, { method: 'POST', body: fd }).then(r => r.json())
      if (data.detail) throw new Error(data.detail)
      setExecuteResult(data)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  // ── Upload ─────────────────────────────────────────────────────────

  async function handleUpload(e) {
    setError(null)
    try {
      const sessionId = await getOrCreateSession()
      const fd = new FormData()
      for (const f of e.target.files) fd.append('files', f)
      fd.append('session_id', sessionId)

      const res = await fetch(`${API}/api/upload`, { method: 'POST', body: fd })
      const data = await res.json()
      if (data.detail) throw new Error(data.detail)

      sessionRef.current = data.session_id
      setUploadedTables(data.tables || [])
      setExecuteResult(null)

      // Detect relations among uploaded tables
      const relFd = new FormData()
      relFd.append('session_id', data.session_id)
      const relRes = await fetch(`${API}/api/relations`, { method: 'POST', body: relFd })
      const relData = await relRes.json()
      setRelations(relData.relations || [])
    } catch (err) {
      setError(err.message)
    }
  }

  // ── Panel drag-resize helpers ───────────────────────────────────────
  function makeDragHandler(startW, setWidth, min, max, invert = false) {
    return function onMouseDown(e) {
      e.preventDefault()
      const startX = e.clientX
      function onMove(e) {
        const delta = invert ? startX - e.clientX : e.clientX - startX
        setWidth(Math.min(max, Math.max(min, startW + delta)))
      }
      function onUp() {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    }
  }

  const onDragMouseDown      = makeDragHandler(leftWidth,  setLeftWidth,  220, 580)
  const onRightDragMouseDown = makeDragHandler(rightWidth, setRightWidth, 200, 500, true)

  // ── Render ─────────────────────────────────────────────────────────

  return (
    <div className="app-wrapper">

      {/* Top navigation */}
      <nav className="top-nav">
        <span className="top-nav__brand">SQL Visualizer</span>
        <div className="top-nav__tabs">
          <button
            className={`top-nav__tab${appMode === 'visualizer' ? ' top-nav__tab--active' : ''}`}
            onClick={() => setAppMode('visualizer')}
          >
            Visualizer
          </button>
          <button
            className={`top-nav__tab${appMode === 'practice' ? ' top-nav__tab--active' : ''}`}
            onClick={() => setAppMode('practice')}
          >
            SQL Lab
          </button>
        </div>
        <div className="top-nav__auth">
          <button
            className="top-nav__auth-btn top-nav__auth-btn--out"
            onClick={toggleTheme}
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >{theme === 'dark' ? 'Light mode' : 'Dark mode'}</button>
          {user ? (
            <>
              <span className="top-nav__user-email">{user.email}</span>
              <button
                className="top-nav__auth-btn top-nav__auth-btn--out"
                onClick={() => supabase?.auth.signOut()}
              >Sign Out</button>
            </>
          ) : (
            <button
              className="top-nav__auth-btn"
              onClick={() => setShowAuth(true)}
            >Sign In</button>
          )}
        </div>
      </nav>

      {showAuth && <AuthModal onClose={() => setShowAuth(false)} />}

      {appMode === 'practice' && <PracticePage onExerciseChange={setExerciseContext} />}

      {appMode === 'visualizer' && (
      <div className="app-root">

      {/* Left — SQL Editor + actions + samples */}
      <div className="sql-editor-container" style={{ width: leftWidth, flexShrink: 0 }}>
        <div className="editor-label-row">
          <span className="editor-label">SQL Query</span>
          <div className="editor-font-controls">
            <button className="editor-font-btn" onClick={() => setEditorFontSize(s => Math.max(10, s - 1))} title="Decrease font size">A−</button>
            <span className="editor-font-size">{editorFontSize}px</span>
            <button className="editor-font-btn" onClick={() => setEditorFontSize(s => Math.min(20, s + 1))} title="Increase font size">A+</button>
          </div>
        </div>
        <SqlEditor
          value={sql}
          onChange={handleSqlChange}
          placeholder="Write your SQL query…"
          className="sql-editor"
          fontSize={editorFontSize}
          theme={theme}
        />

        {/* Action row lives directly under the editor */}
        <div className="editor-actions">
          <button className="btn-parse" onClick={() => triggerParse(sql)} disabled={animating || parsing}>
            {parsing ? 'Parsing…' : 'Parse'}
          </button>
          <button className="btn-execute" onClick={handleExecute} disabled={loading || animating}>
            {loading || animating ? 'Running…' : 'Execute'}
          </button>
          <label className="btn-upload">
            Upload CSV
            <input type="file" multiple onChange={handleUpload} accept=".csv" />
          </label>
        </div>

        {error && <div className="error-banner">{error}</div>}

        {/* Sample Queries */}
        <div className="samples-section">
          <button
            className="samples-toggle"
            onClick={() => setShowSamples(v => !v)}
          >
            <span className="samples-toggle__label">Sample Queries</span>
            <span className="samples-toggle__arrow">{showSamples ? '▲' : '▼'}</span>
          </button>
          {showSamples && (
            <div className="samples-list">
              {SAMPLE_QUERIES.map((q, i) => (
                <div key={i} className="sample-card">
                  <div className="sample-card__header">
                    <span className="sample-card__title">{q.title}</span>
                    <button
                      className="sample-card__use"
                      onClick={() => {
                        setSql(q.sql)
                        triggerParse(q.sql)
                        setShowSamples(false)
                      }}
                    >
                      Use
                    </button>
                  </div>
                  <div className="sample-card__desc">{q.desc}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Drag handle between left and center */}
      <div className="panel-resize-handle" onMouseDown={onDragMouseDown}>
        <div className="panel-resize-handle__bar" />
      </div>

      {/* Center — Pipeline / ERD */}
      <div className="center-panel" style={{ flex: 1, minWidth: 0 }}>
        <div className="view-tabs">
          <button
            className={`view-tab${centerView === 'pipeline' ? ' view-tab--active' : ''}`}
            onClick={() => setCenterView('pipeline')}
          >
            Execution Pipeline
          </button>
          <button
            className={`view-tab${centerView === 'erd' ? ' view-tab--active' : ''}`}
            onClick={() => setCenterView('erd')}
          >
            ERD Diagram
          </button>
          {/* Performance tab — hidden for now
          <button
            className={`view-tab${centerView === 'performance' ? ' view-tab--active' : ''}${performance.length > 0 ? ' view-tab--has-findings' : ''}`}
            onClick={() => setCenterView('performance')}
          >
            Performance
            {performance.length > 0 && (
              <span className="perf-tab-count">{performance.length}</span>
            )}
          </button>
          */}
        </div>

        <div className="main-view">
          {centerView === 'pipeline'
            ? <PipelineView stages={stages} aggs={aggs} ctes={ctes} windows={windows} highlightIdx={highlightIdx} animating={animating} ctePipelineHighlight={ctePipelineHighlight} />
            : /* centerView === 'performance'
            ? <PerformanceView findings={performance} />
            : */ <ERDView
                parseGraph={parseGraph}
                aggs={aggs}
                windows={windows}
                uploadedTables={uploadedTables}
                inferredCols={inferredCols}
                onTableSelect={setSelectedTable}
              />
          }
        </div>

        {centerView === 'erd' && selectedTable && (
          <TableInfoCard table={selectedTable} onClose={() => setSelectedTable(null)} />
        )}
      </div>

      {/* Drag handle between center and right panel */}
      <div className="panel-resize-handle" onMouseDown={onRightDragMouseDown}>
        <div className="panel-resize-handle__bar" />
      </div>

      {/* Right — Context: complexity, tables, query plan, results */}
      <div className="right-panel" style={{ width: rightWidth }}>

        <ComplexityMeter complexity={complexity} />

        {sessionRef.current && (
          <div className="session-indicator">
            <span className="session-indicator__dot" />
            Live session
          </div>
        )}

        {uploadedTables.length > 0 && (
          <div className="right-section">
            <div className="right-section__label">Uploaded Tables</div>
            <div className="table-list">
              {uploadedTables.map(t => (
                <div key={t.name} className="table-chip">
                  <span className="table-chip__name">{t.name}</span>
                  <span className="table-chip__rows">{t.rows} rows</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {executeResult?.plan?.length > 0 && (
          <div className="right-section">
            <div className="right-section__label">Query Plan</div>
            <ol className="plan-list">
              {executeResult.plan.map((p, i) => (
                <li key={i} className="plan-item">{p.detail}</li>
              ))}
            </ol>
          </div>
        )}

        {executeResult?.sample?.columns?.length > 0 && (
          <div className="right-section">
            <div className="right-section__label">
              {executeResult.sample.is_simulated ? 'Sample Result' : 'Results'}
              <span className="row-count">
                {executeResult.sample.is_simulated
                  ? '1 row'
                  : `${executeResult.sample.rows.length} rows`}
              </span>
            </div>
            <ResultTable
              columns={executeResult.sample.columns}
              rows={executeResult.sample.rows}
            />
            {executeResult.sample.is_simulated && (
              <div className="simulated-note">
                Simulated values — SQL is not executed against the database.
              </div>
            )}
          </div>
        )}

      </div>
      </div>
      )}

      <ChatBot exerciseContext={appMode === 'practice' ? exerciseContext : null} />
    </div>
  )
}

// ── Pipeline ──────────────────────────────────────────────────────────

const AGG_COLOR = { SUM: 'violet', COUNT: 'green', AVG: 'blue', MIN: 'amber', MAX: 'amber' }

// ── Performance Analysis ──────────────────────────────────────────────

const PERF_LEVEL = {
  critical: { color: '#e07060', bg: 'rgba(224,112,96,0.08)', border: 'rgba(224,112,96,0.25)', label: 'CRITICAL' },
  high:     { color: '#e09048', bg: 'rgba(224,144,72,0.08)', border: 'rgba(224,144,72,0.25)', label: 'HIGH' },
  medium:   { color: '#d9a441', bg: 'rgba(217,164,65,0.08)', border: 'rgba(217,164,65,0.25)', label: 'MEDIUM' },
  low:      { color: '#34c98a', bg: 'rgba(52,201,138,0.08)', border: 'rgba(52,201,138,0.25)', label: 'LOW' },
}

function PerformanceView({ findings }) {
  if (!findings || findings.length === 0) {
    return (
      <div className="perf-empty">
        <div className="perf-empty__icon">✓</div>
        <div className="perf-empty__title">No issues detected</div>
        <div className="perf-empty__sub">Write or paste a query to analyze its performance characteristics.</div>
      </div>
    )
  }

  return (
    <div className="perf-view">
      <div className="perf-header">
        <span className="perf-header__title">Performance Analysis</span>
        <span className="perf-header__sub">{findings.length} finding{findings.length !== 1 ? 's' : ''} · ranked by estimated cost</span>
      </div>
      <div className="perf-list">
        {findings.map((f, i) => {
          const lvl = PERF_LEVEL[f.level] || PERF_LEVEL.low
          return (
            <div key={i} className="perf-card" style={{ borderColor: lvl.border, background: lvl.bg }}>
              {/* Header row */}
              <div className="perf-card__head">
                <span className="perf-card__badge" style={{ color: lvl.color, borderColor: lvl.border }}>
                  {lvl.label}
                </span>
                <span className="perf-card__op">{f.operation}</span>
              </div>

              {/* Cost bar */}
              <div className="perf-bar-track">
                <div
                  className="perf-bar-fill"
                  style={{ width: `${f.weight}%`, background: lvl.color + '55' }}
                />
              </div>

              {/* Body */}
              <div className="perf-card__body">
                <div className="perf-section">
                  <span className="perf-section__icon">⚡</span>
                  <div>
                    <div className="perf-section__label">Why it's slow</div>
                    <div className="perf-section__text">{f.reason}</div>
                  </div>
                </div>

                <div className="perf-section">
                  <span className="perf-section__icon">📖</span>
                  <div>
                    <div className="perf-section__label">SQL Concept</div>
                    <div className="perf-section__text">{f.concept}</div>
                  </div>
                </div>

                <div className="perf-section">
                  <span className="perf-section__icon">💡</span>
                  <div>
                    <div className="perf-section__label">How to fix</div>
                    <div className="perf-section__text perf-section__text--tip">{f.tip}</div>
                  </div>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Pipeline ──────────────────────────────────────────────────────────

function InfoTooltip({ lines }) {
  const [open, setOpen] = React.useState(false)
  const [direction, setDirection] = React.useState('up')
  const wrapRef = React.useRef(null)

  function computeDirection() {
    if (wrapRef.current) {
      const rect = wrapRef.current.getBoundingClientRect()
      // tooltip is ~220px tall; flip down if not enough room above
      setDirection(rect.top > 240 ? 'up' : 'down')
    }
  }

  return (
    <span className="info-tooltip-wrap"
      ref={wrapRef}
      onMouseEnter={() => { computeDirection(); setOpen(true) }}
      onMouseLeave={() => setOpen(false)}
      onClick={() => { computeDirection(); setOpen(v => !v) }}
    >
      <span className="info-tooltip-icon">ℹ</span>
      {open && (
        <div className={`info-tooltip-box info-tooltip-box--${direction}`}>
          {lines.map((line, i) =>
            line === '' ? <div key={i} className="info-tooltip-spacer" /> :
            line.startsWith('•') ? <div key={i} className="info-tooltip-bullet">{line}</div> :
            line.startsWith('##') ? <div key={i} className="info-tooltip-heading">{line.slice(3)}</div> :
            <div key={i} className="info-tooltip-line">{line}</div>
          )}
        </div>
      )}
    </span>
  )
}

const CTE_INFO_LINES = [
  '## How CTEs work in memory',
  '',
  'CTEs (WITH clauses) are evaluated before the outer query. In most databases each CTE is materialised — computed once and held in a temporary buffer. The outer query reads from that buffer.',
  '',
  '• SQLite & PostgreSQL may inline a CTE referenced only once (no materialisation cost)',
  '• PostgreSQL: WITH x AS MATERIALIZED / NOT MATERIALIZED lets you override this',
  '• A CTE referenced multiple times is materialised once; further reads hit the buffer',
  '• Recursive CTEs (WITH RECURSIVE) are always materialised — built row-by-row',
  '• The buffer has no persistent storage — discarded when the query finishes',
]

export function PipelineView({ stages, aggs, ctes, windows, highlightIdx, animating, ctePipelineHighlight }) {
  const hasStages = stages && stages.length > 0
  const hasCTEs   = ctes && ctes.length > 0

  if (!hasStages && !hasCTEs) {
    return (
      <div className="view-empty">
        <div className="view-empty__icon">⬡</div>
        <p>Write a SQL query to see the execution pipeline</p>
        <p className="view-empty__hint">
          SQL doesn't run top-to-bottom — FROM runs first, SELECT runs last.
        </p>
      </div>
    )
  }

  return (
    <div className="pipeline-scroll">

      {/* ── CTE sub-pipelines ── */}
      {hasCTEs && ctes.map((cte, ci) => {
        const isCteActive = ctePipelineHighlight?.ci === ci
        return (
          <div key={ci} className={`pipeline-block${isCteActive ? ' pipeline-block--active' : ''}`}>
            <div className="pipeline-block__label pipeline-block__label--cte">
              CTE: {cte.name.toUpperCase()}
              <InfoTooltip lines={CTE_INFO_LINES} />
            </div>
            <div className="pipeline-block__stages">
              {(cte.stages || []).map((stage, si) => {
                const isActive = isCteActive && ctePipelineHighlight?.si === si
                const isPast   = isCteActive && si < ctePipelineHighlight?.si
                return (
                  <React.Fragment key={si}>
                    <PipelineNode stage={stage} isActive={isActive} isPast={isPast} stepNum={si + 1} delay={si * 30} />
                    {si < cte.stages.length - 1 && (
                      <div className={`pipeline-connector${isPast || isActive ? ' pipeline-connector--lit' : ''}`} />
                    )}
                  </React.Fragment>
                )
              })}
            </div>
          </div>
        )
      })}

      {/* ── Outer / main query pipeline ── */}
      {hasStages && (
        <div className="pipeline-block">
          {hasCTEs && (
            <div className="pipeline-block__label pipeline-block__label--outer">
              OUTER QUERY
            </div>
          )}
          <div className="pipeline-block__stages">
            {stages.map((stage, i) => {
              const isActive = i === highlightIdx
              const isPast   = animating && i < highlightIdx
              return (
                <React.Fragment key={i}>
                  <PipelineNode stage={stage} isActive={isActive} isPast={isPast} stepNum={i + 1} delay={i * 35} />
                  {i < stages.length - 1 && (
                    <div className={`pipeline-connector${isPast || isActive ? ' pipeline-connector--lit' : ''}`} />
                  )}
                </React.Fragment>
              )
            })}
          </div>
        </div>
      )}

      {aggs && aggs.length > 0 && (
        <div className="agg-section">
          <div className="agg-section__label">Aggregate Functions</div>
          <div className="agg-grid">
            {aggs.map((a, i) => {
              const color = AGG_COLOR[a.func] || 'violet'
              return (
                <div key={i} className={`agg-card agg-card--${color}`}>
                  <div className="agg-card__header">
                    <span className="agg-card__func">{a.func}</span>
                    {a.distinct && <span className="agg-card__distinct">DISTINCT</span>}
                  </div>
                  <div className="agg-card__args">{a.args}</div>
                  {a.alias && (
                    <div className="agg-card__alias">
                      <span className="agg-card__arrow">→</span> {a.alias}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Window functions — evaluated after SELECT */}
      {windows && windows.length > 0 && (
        <div className="win-section">
          <div className="win-section__label">Window Functions</div>
          <div className="win-grid">
            {windows.map((w, i) => (
              <div key={i} className="win-card">
                <div className="win-card__header">
                  <span className="win-card__func">{w.func}</span>
                  {w.args && <span className="win-card__args">({w.args})</span>}
                </div>
                {w.partition_by.length > 0 && (
                  <div className="win-card__clause">
                    <span className="win-card__kw">PARTITION BY</span>
                    <span className="win-card__val">{w.partition_by.join(', ')}</span>
                  </div>
                )}
                {w.order_by.length > 0 && (
                  <div className="win-card__clause">
                    <span className="win-card__kw">ORDER BY</span>
                    <span className="win-card__val">{w.order_by.join(', ')}</span>
                  </div>
                )}
                {w.alias && (
                  <div className="win-card__alias">
                    <span className="win-card__arrow">→</span> {w.alias}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

    </div>
  )
}

function PipelineNode({ stage, isActive, isPast, stepNum, delay = 0 }) {
  const color = stageColor(stage.type)
  let cls = `pipeline-node pipeline-node--${color}`
  if (isActive) cls += ' pipeline-node--active'
  else if (isPast) cls += ' pipeline-node--past'

  return (
    <div className={cls} style={{ animationDelay: `${delay}ms` }}>
      <div className="pipeline-node__step">{stepNum}</div>
      <div className="pipeline-node__body">
        <span className="pipeline-node__type">{stage.type}</span>
        <span className="pipeline-node__detail">{stage.detail}</span>
      </div>
      {isActive && <div className="pipeline-node__glow" />}
    </div>
  )
}

// ── ERD — hierarchical SQL join graph ────────────────────────────────

export function ERDView({ parseGraph, aggs, windows, uploadedTables, inferredCols, onTableSelect }) {
  const svgRef = useRef(null)
  const zoomBehavior = useRef(null)
  const svgSel = useRef(null)
  const fitTransform = useRef(null)
  const [zoomPct, setZoomPct] = useState(100)
  const callbackRef = useRef(onTableSelect)
  const { theme } = useTheme()
  useEffect(() => { callbackRef.current = onTableSelect })

  useEffect(() => {
    if (!svgRef.current || !parseGraph?.nodes?.length) return
    const result = drawJoinGraph(
      svgRef.current,
      parseGraph,
      aggs || [],
      windows || [],
      uploadedTables || [],
      inferredCols || {},
      (t) => callbackRef.current?.(t),
      (k) => setZoomPct(Math.round(k * 100)),
      (t) => { fitTransform.current = t },
      theme
    )
    zoomBehavior.current = result.zoom
    svgSel.current = result.svg
  }, [parseGraph, uploadedTables, inferredCols, windows, theme])

  function doZoom(factor) {
    if (!svgSel.current || !zoomBehavior.current) return
    svgSel.current.transition().duration(180).call(zoomBehavior.current.scaleBy, factor)
  }
  function doReset() {
    if (!svgSel.current || !zoomBehavior.current) return
    const t = fitTransform.current || d3.zoomIdentity
    svgSel.current.transition().duration(220).call(zoomBehavior.current.transform, t)
  }

  if (!parseGraph?.nodes?.length) {
    return (
      <div className="view-empty">
        <div className="view-empty__icon">⬡</div>
        <p>Write a SQL query to see the join graph</p>
        <p className="view-empty__hint">
          JOINs between tables will appear here as an interactive graph.
        </p>
      </div>
    )
  }

  return (
    <div className="erd-container">
      <div className="erd-controls">
        <button className="erd-btn" onClick={() => doZoom(0.8)}>−</button>
        <span className="erd-zoom-pct">{zoomPct}%</span>
        <button className="erd-btn" onClick={() => doZoom(1.25)}>+</button>
        <button className="erd-btn erd-btn--muted" onClick={doReset}>Reset</button>
      </div>
      <svg ref={svgRef} className="erd-svg" />
    </div>
  )
}

function buildJoinTree(graph) {
  const { nodes, links } = graph
  if (!nodes?.length) return null

  const nodeById = Object.fromEntries(nodes.map(n => [n.id, n]))
  const childLinksOf = {}
  ;(links || []).forEach(link => {
    const src = link.source?.id ?? link.source
    if (!childLinksOf[src]) childLinksOf[src] = []
    childLinksOf[src].push(link)
  })

  function makeTable(nodeId, isRoot = false) {
    const n = nodeById[nodeId]
    if (!n) return null
    return {
      type: 'table', id: nodeId,
      label: n.label, alias: n.alias || '', isRoot,
      isCTE: n.isCTE || false,
      isSubquery: n.isSubquery || false,
      isResult: n.isResult || false,
      subquerySQL: n.subquerySQL || '',
      cteTables: n.cteTables || [],
      children: (childLinksOf[nodeId] || []).map(link => {
        const tgt = link.target?.id ?? link.target
        return {
          type: 'join', id: `join_${link.id}`,
          joinType: link.label || 'JOIN',
          on: link.on || '',
          children: [makeTable(tgt, false)].filter(Boolean),
        }
      }),
    }
  }

  return makeTable(nodes[0].id, true)
}

const AGG_BADGE_COLOR = { SUM:'#9b72f8', COUNT:'#34c98a', AVG:'#5090e8', MIN:'#c9963a', MAX:'#c9963a' }
const WIN_BADGE_COLOR = '#22c8d4'

function buildTableAggsMap(aggs, graphNodes) {
  const map = {}  // nodeId → [{func, distinct, args}]
  if (!aggs || !graphNodes) return map
  graphNodes.forEach(n => {
    const alias = (n.alias || n.label).toLowerCase()
    const nodeAggs = aggs.filter(a =>
      new RegExp(`\\b${alias}\\b`, 'i').test(a.args)
    )
    if (nodeAggs.length) map[n.id] = nodeAggs
  })
  return map
}

function buildTableWindowsMap(windows, graphNodes) {
  const map = {}  // nodeId → [{func, ...}]
  if (!windows || !graphNodes) return map
  graphNodes.forEach(n => {
    const alias = (n.alias || n.label).toLowerCase()
    const nodeWins = windows.filter(w => {
      const refs = [...(w.partition_by || []), ...(w.order_by || [])].join(' ')
      return new RegExp(`\\b${alias}\\b`, 'i').test(refs)
    })
    if (nodeWins.length) map[n.id] = nodeWins
  })
  return map
}

function drawJoinGraph(svgEl, parseGraph, aggs, windows, uploadedTables, inferredCols, onTableSelect, onZoom, onFit, theme = 'dark') {
  const pal = ERD_PALETTE[theme] || ERD_PALETTE.dark
  const W = svgEl.clientWidth || 680
  const H = svgEl.clientHeight || 420

  // Restart CSS fade-in animation so new content materialises smoothly
  svgEl.classList.remove('erd-redrawing')
  void svgEl.offsetWidth  // force reflow to reset animation
  svgEl.classList.add('erd-redrawing')

  d3.select(svgEl).selectAll('*').remove()
  const svg = d3.select(svgEl)

  // Dot-grid background
  const defs = svg.append('defs')
  const pat = defs.append('pattern')
    .attr('id', 'jg-dots').attr('width', 24).attr('height', 24)
    .attr('patternUnits', 'userSpaceOnUse')
  pat.append('circle').attr('cx', 1).attr('cy', 1).attr('r', 0.8).attr('fill', pal.dot)
  svg.append('rect').attr('width', '100%').attr('height', '100%').attr('fill', 'url(#jg-dots)')

  const g = svg.append('g')

  const treeData = buildJoinTree(parseGraph)
  if (!treeData) return { zoom: null, svg }

  const tableAggsMap = buildTableAggsMap(aggs, parseGraph.nodes)
  const tableWinsMap = buildTableWindowsMap(windows, parseGraph.nodes)

  const root = d3.hierarchy(treeData)

  const TW = 176, TH = 90
  const JOIN_W = 280, JOIN_HEADER_H = 44, COL_ROW_H = 13, MAX_JOIN_COLS = 5

  function getJoinMeta(d) {
    const jt = d.data.joinType || ''
    if (d.data.type !== 'join' || jt === 'CTE' || jt === 'SUBQUERY' || jt === 'SELECT') return null
    const leftLabel  = d.parent?.data?.label || ''
    const rightLabel = d.data.children?.[0]?.label || ''
    const leftCols   = inferredCols[leftLabel.toLowerCase()]  || []
    const rightCols  = inferredCols[rightLabel.toLowerCase()] || []
    const hasCols = leftCols.length > 0 || rightCols.length > 0
    const rows = hasCols ? Math.min(Math.max(leftCols.length, rightCols.length), MAX_JOIN_COLS) : 0
    const height = hasCols ? JOIN_HEADER_H + rows * COL_ROW_H + 22 : 50
    return { leftLabel, rightLabel, leftCols, rightCols, hasCols, rows, height }
  }
  function nodeHalf(d) {
    if (d.data.type === 'table') return TH / 2
    const m = getJoinMeta(d)
    return (m?.height ?? 50) / 2
  }
  function colKindInline(colName, tableName) {
    const n = colName.toLowerCase()
    const t = (tableName || '').toLowerCase()
    const s = t.endsWith('ies') ? t.slice(0,-3)+'y'
      : t.endsWith('ses') || t.endsWith('xes') ? t.slice(0,-2)
      : t.endsWith('s') ? t.slice(0,-1) : t
    if (n === 'id' || n === `${t}_id` || n === `${s}_id`) return 'pk'
    if (n.endsWith('_id')) return 'fk'
    return null
  }

  const tree = d3.tree()
    .nodeSize([330, 210])
    .separation((a, b) => a.parent === b.parent ? 1.2 : 1.6)
  tree(root)

  const allNodes = root.descendants()
  const meanX = d3.mean(allNodes, d => d.x) ?? 0
  const cx = W / 2 - meanX

  // Connector lines — curved from bottom-of-source to top-of-target
  g.append('g').attr('class', 'jg-links').selectAll('path').data(root.links()).join('path')
    .attr('fill', 'none')
    .attr('stroke', d => {
      const jt = d.source.data.joinType || d.target.data.joinType || ''
      if (jt === 'CTE') return 'rgba(32,184,160,0.4)'
      if (jt === 'SUBQUERY') return 'rgba(217,164,65,0.5)'
      if (jt === 'SELECT') return 'rgba(52,201,138,0.4)'
      return pal.connectorDefault
    })
    .attr('stroke-width', 1.5)
    .attr('stroke-dasharray', d => {
      const jt = d.source.data.joinType || d.target.data.joinType || ''
      if (jt === 'CTE') return '6 3'
      if (jt === 'SUBQUERY') return '4 3'
      if (jt === 'SELECT') return null
      return null
    })
    .attr('d', d => {
      const sH = nodeHalf(d.source)
      const tH = nodeHalf(d.target)
      const sx = d.source.x + cx, sy = d.source.y + sH + 50
      const tx = d.target.x + cx, ty = d.target.y - tH + 50
      const m = (sy + ty) / 2
      return `M${sx},${sy} C${sx},${m} ${tx},${m} ${tx},${ty}`
    })

  // Node groups
  const nodeG = g.append('g').attr('class', 'jg-nodes').selectAll('g').data(allNodes).join('g')
    .attr('transform', d => `translate(${d.x + cx}, ${d.y + 50})`)

  nodeG.each(function(d) {
    const nd = d.data
    const sel = d3.select(this)

    if (nd.type === 'table') {

      // ── Subquery node ────────────────────────────────────────────────
      if (nd.isSubquery) {
        const SQ = '#c9963a'
        sel.append('rect').attr('class', 'jg-card')
          .attr('x', -TW / 2).attr('y', -TH / 2)
          .attr('width', TW).attr('height', TH).attr('rx', 7)
          .attr('fill', pal.sqCardFill)
          .attr('stroke', SQ).attr('stroke-width', 1.5)
          .attr('stroke-dasharray', '4 3')

        // SUBQUERY badge
        const BW = 70, BH = 18
        sel.append('rect')
          .attr('x', -BW / 2).attr('y', -TH / 2 - BH / 2 + 1)
          .attr('width', BW).attr('height', BH).attr('rx', 4)
          .attr('fill', SQ)
        sel.append('text')
          .attr('x', 0).attr('y', -TH / 2 + 7)
          .attr('text-anchor', 'middle').attr('fill', '#0b0a06')
          .attr('font-size', 9).attr('font-weight', '800').attr('font-family', 'monospace')
          .text('SUBQUERY')

        // FROM source label
        sel.append('text').attr('x', 0).attr('y', -20)
          .attr('text-anchor', 'middle').attr('fill', SQ)
          .attr('font-size', 11).attr('font-weight', '700').attr('font-family', 'monospace')
          .text(`FROM ${nd.cteTables?.[0] || nd.alias || ''}`)

        // SQL preview (up to 2 lines of 26 chars each)
        const sql = nd.subquerySQL || ''
        const lines = sql.match(/.{1,26}/g) || ['']
        lines.slice(0, 2).forEach((line, li) => {
          sel.append('text').attr('x', 0).attr('y', -4 + li * 13)
            .attr('text-anchor', 'middle').attr('fill', pal.sqPreviewText)
            .attr('font-size', 9).attr('font-family', 'monospace')
            .text(li === 1 && sql.length > 52 ? line.slice(0, 23) + '…' : line)
        })
        return
      }

      // ── Result node ──────────────────────────────────────────────────
      if (nd.isResult) {
        const RC = '#34c98a'
        sel.append('rect').attr('class', 'jg-card')
          .attr('x', -TW / 2).attr('y', -TH / 2)
          .attr('width', TW).attr('height', TH).attr('rx', 7)
          .attr('fill', pal.resultCardFill)
          .attr('stroke', RC).attr('stroke-width', 1.5)

        // RESULT badge
        const BW = 56, BH = 18
        sel.append('rect')
          .attr('x', -BW / 2).attr('y', -TH / 2 - BH / 2 + 1)
          .attr('width', BW).attr('height', BH).attr('rx', 4)
          .attr('fill', RC)
        sel.append('text')
          .attr('x', 0).attr('y', -TH / 2 + 7)
          .attr('text-anchor', 'middle').attr('fill', '#0b0c0d')
          .attr('font-size', 9).attr('font-weight', '800').attr('font-family', 'monospace')
          .text('RESULT')

        // Label
        sel.append('text').attr('x', 0).attr('y', -20)
          .attr('text-anchor', 'middle').attr('fill', RC)
          .attr('font-size', 13).attr('font-weight', '700').attr('font-family', 'monospace')
          .text('SELECT')

        // Detail lines (alias holds the detail text)
        const detail = nd.alias || ''
        const parts = detail.split(' · ')
        parts.slice(0, 2).forEach((p, pi) => {
          sel.append('text').attr('x', 0).attr('y', -4 + pi * 13)
            .attr('text-anchor', 'middle').attr('fill', '#2a9a60')
            .attr('font-size', 9).attr('font-family', 'monospace')
            .text(p)
        })
        return
      }

      // ── Regular table / CTE node ─────────────────────────────────────
      const isCTE = nd.isCTE
      const borderColor = isCTE ? '#20b8a0' : (nd.isRoot ? '#c9963a' : pal.borderDefault)
      const hoverColor = isCTE ? '#34d4bb' : '#a78bfa'
      const cardFill = isCTE ? pal.cteCardFill : pal.cardFill

      // Hover + click
      sel.style('cursor', 'pointer')
        .on('click', ev => {
          ev.stopPropagation()
          const uploaded = uploadedTables.find(t => t.name === nd.label)
          if (uploaded) {
            onTableSelect({ ...uploaded, label: nd.label, alias: nd.alias })
          } else {
            const rawCols = inferredCols[nd.label.toLowerCase()] || []
            onTableSelect({
              name: nd.label,
              rows: 0,
              columns: rawCols.map(c => ({ name: c, type: '?' })),
              isInferred: true,
              isCTE: nd.isCTE || false,
              label: nd.label,
              alias: nd.alias,
            })
          }
        })
        .on('mouseenter', function() {
          sel.select('.jg-card').attr('stroke', hoverColor).attr('stroke-width', 2)
        })
        .on('mouseleave', function() {
          sel.select('.jg-card').attr('stroke', borderColor).attr('stroke-width', 1.5)
        })

      // Card
      const card = sel.append('rect').attr('class', 'jg-card')
        .attr('x', -TW / 2).attr('y', -TH / 2)
        .attr('width', TW).attr('height', TH).attr('rx', 7)
        .attr('fill', cardFill)
        .attr('stroke', borderColor)
        .attr('stroke-width', 1.5)
      if (isCTE) card.attr('stroke-dasharray', '5 3')

      // Top badge — SOURCE (root, non-CTE) or CTE
      const BH = 18
      if (isCTE) {
        const BW = 44
        sel.append('rect')
          .attr('x', -BW / 2).attr('y', -TH / 2 - BH / 2 + 1)
          .attr('width', BW).attr('height', BH).attr('rx', 4)
          .attr('fill', '#20b8a0')
        sel.append('text')
          .attr('x', 0).attr('y', -TH / 2 + 7)
          .attr('text-anchor', 'middle').attr('fill', '#051210')
          .attr('font-size', 9).attr('font-weight', '800').attr('font-family', 'monospace')
          .text('CTE')
      } else if (nd.isRoot) {
        const BW = 62
        sel.append('rect')
          .attr('x', -BW / 2).attr('y', -TH / 2 - BH / 2 + 1)
          .attr('width', BW).attr('height', BH).attr('rx', 4)
          .attr('fill', '#c9963a')
        sel.append('text')
          .attr('x', 0).attr('y', -TH / 2 + 7)
          .attr('text-anchor', 'middle').attr('fill', '#0b0c0d')
          .attr('font-size', 9).attr('font-weight', '800').attr('font-family', 'monospace')
          .text('SOURCE')
      }

      // Table name
      sel.append('text').attr('x', 0).attr('y', -24)
        .attr('text-anchor', 'middle').attr('fill', isCTE ? pal.cteNameText : pal.tableNameText)
        .attr('font-size', 14).attr('font-weight', '700').attr('font-family', 'monospace')
        .text(nd.label)

      // Sub-label: alias or CTE source tables
      if (isCTE && nd.cteTables && nd.cteTables.length > 0) {
        const viaText = 'via: ' + nd.cteTables.slice(0, 2).join(', ') + (nd.cteTables.length > 2 ? '…' : '')
        sel.append('text').attr('x', 0).attr('y', -9)
          .attr('text-anchor', 'middle').attr('fill', '#20b8a0').attr('opacity', 0.65)
          .attr('font-size', 9).attr('font-family', 'monospace')
          .text(viaText)
      } else if (nd.alias && nd.alias !== nd.label) {
        sel.append('text').attr('x', 0).attr('y', -9)
          .attr('text-anchor', 'middle').attr('fill', pal.aliasText)
          .attr('font-size', 10).attr('font-family', 'monospace')
          .text(`alias: ${nd.alias}`)
      }

      // Badge rows: aggregate (row 1) + window (row 2 or row 1 if no aggs)
      const nodeAggs = tableAggsMap[nd.id] || []
      const nodeWins = tableWinsMap[nd.id] || []
      const MAX_BADGES = 3
      const BW2 = 50, BH2 = 15, GAP = 3

      function drawBadgeRow(items, colorFn, labelFn, byStart) {
        const visible = items.slice(0, MAX_BADGES)
        const extra = items.length - MAX_BADGES
        const count = visible.length + (extra > 0 ? 1 : 0)
        const totalW = count * BW2 + (count - 1) * GAP
        let bx = -totalW / 2
        visible.forEach(item => {
          const col = colorFn(item)
          const lbl = labelFn(item)
          sel.append('rect')
            .attr('x', bx).attr('y', byStart)
            .attr('width', BW2).attr('height', BH2).attr('rx', 3)
            .attr('fill', col + '18').attr('stroke', col + '55').attr('stroke-width', 0.8)
          sel.append('text')
            .attr('x', bx + BW2 / 2).attr('y', byStart + 10)
            .attr('text-anchor', 'middle').attr('fill', col)
            .attr('font-size', 8).attr('font-weight', '800').attr('font-family', 'monospace')
            .text(lbl)
          bx += BW2 + GAP
        })
        if (extra > 0) {
          sel.append('rect')
            .attr('x', bx).attr('y', byStart)
            .attr('width', BW2).attr('height', BH2).attr('rx', 3)
            .attr('fill', pal.extraBadgeFill).attr('stroke', pal.extraBadgeStroke).attr('stroke-width', 0.8)
          sel.append('text')
            .attr('x', bx + BW2 / 2).attr('y', byStart + 10)
            .attr('text-anchor', 'middle').attr('fill', pal.extraBadgeText)
            .attr('font-size', 8).attr('font-weight', '700').attr('font-family', 'monospace')
            .text(`+${extra}`)
        }
      }

      if (nodeAggs.length > 0) {
        drawBadgeRow(
          nodeAggs,
          a => AGG_BADGE_COLOR[a.func] || '#9b72f8',
          a => a.func + (a.distinct ? '·D' : ''),
          8
        )
      }
      if (nodeWins.length > 0) {
        const winBy = nodeAggs.length > 0 ? 28 : 8
        drawBadgeRow(
          nodeWins,
          () => WIN_BADGE_COLOR,
          w => w.func.length > 5 ? w.func.slice(0, 4) + '…' : w.func,
          winBy
        )
      }

    } else {
      const isCTEBox    = nd.joinType === 'CTE'
      const isSQBox     = nd.joinType === 'SUBQUERY'
      const isSelectBox = nd.joinType === 'SELECT'
      const isJoin      = !isCTEBox && !isSQBox && !isSelectBox

      const labelColor = isCTEBox ? '#20b8a0' : isSQBox ? '#d9a441' : isSelectBox ? '#34c98a' : '#4d82c8'

      if (!isJoin) {
        // ── CTE / SUBQUERY / SELECT connector — compact pill ────────────
        const CW = 200, CH = 50
        const boxFill   = isCTEBox ? pal.ctePillFill : isSQBox ? pal.sqPillFill : pal.selectPillFill
        const boxStroke = isCTEBox ? 'rgba(32,184,160,0.35)' : isSQBox ? 'rgba(217,164,65,0.45)' : 'rgba(52,201,138,0.4)'
        const accentFill = isCTEBox ? pal.cteAccentFill : isSQBox ? pal.sqAccentFill : pal.selectAccentFill
        const labelText  = isCTEBox ? '→ CTE output' : isSQBox ? '→ SUBQUERY' : '→ SELECT'
        sel.append('rect')
          .attr('x', -CW/2).attr('y', -CH/2).attr('width', CW).attr('height', CH).attr('rx', 5)
          .attr('fill', boxFill).attr('stroke', boxStroke).attr('stroke-width', 1)
          .attr('stroke-dasharray', (isCTEBox || isSQBox) ? '4 2' : null)
        sel.append('rect')
          .attr('x', -CW/2).attr('y', -CH/2).attr('width', CW).attr('height', 2).attr('rx', 5)
          .attr('fill', accentFill)
        sel.append('text').attr('x', 0).attr('y', 0)
          .attr('text-anchor', 'middle').attr('fill', labelColor)
          .attr('font-size', 10).attr('font-weight', '700').attr('font-family', 'monospace')
          .text(labelText)

      } else {
        // ── JOIN result card — shows both tables + ON + column pairs ────
        const meta   = getJoinMeta(d)
        const actualH = meta?.height ?? 50
        const halfH  = actualH / 2

        // Card background
        sel.append('rect')
          .attr('x', -JOIN_W/2).attr('y', -halfH)
          .attr('width', JOIN_W).attr('height', actualH).attr('rx', 6)
          .attr('fill', pal.joinCardFill).attr('stroke', pal.joinCardStroke).attr('stroke-width', 1)

        // Top accent bar
        sel.append('rect')
          .attr('x', -JOIN_W/2).attr('y', -halfH)
          .attr('width', JOIN_W).attr('height', 2).attr('rx', 6)
          .attr('fill', pal.joinAccentBar)

        // "leftTable ── JOIN TYPE ── rightTable" header
        const lTrunc = (meta?.leftLabel  || '').slice(0, 11)
        const rTrunc = (meta?.rightLabel || '').slice(0, 11)
        const headerY = -halfH + 16

        sel.append('text').attr('x', -JOIN_W/2 + 10).attr('y', headerY)
          .attr('fill', pal.joinHeaderText).attr('font-size', 9).attr('font-weight', '700').attr('font-family', 'monospace')
          .text(lTrunc)

        sel.append('text').attr('x', 0).attr('y', headerY)
          .attr('text-anchor', 'middle').attr('fill', labelColor)
          .attr('font-size', 9).attr('font-weight', '800').attr('font-family', 'monospace')
          .text(nd.joinType || 'JOIN')

        sel.append('text').attr('x', JOIN_W/2 - 10).attr('y', headerY)
          .attr('text-anchor', 'end').attr('fill', pal.joinHeaderText)
          .attr('font-size', 9).attr('font-weight', '700').attr('font-family', 'monospace')
          .text(rTrunc)

        // ON condition
        if (nd.on) {
          const onText = nd.on.length > 44 ? nd.on.slice(0, 43) + '…' : nd.on
          sel.append('text').attr('x', 0).attr('y', -halfH + 30)
            .attr('text-anchor', 'middle').attr('fill', pal.joinOnText)
            .attr('font-size', 8).attr('font-family', 'monospace')
            .text(`ON  ${onText}`)
        }

        if (meta?.hasCols) {
          const divY = -halfH + JOIN_HEADER_H

          // Horizontal divider
          sel.append('line')
            .attr('x1', -JOIN_W/2 + 4).attr('x2', JOIN_W/2 - 4)
            .attr('y1', divY).attr('y2', divY)
            .attr('stroke', pal.joinDivider).attr('stroke-width', 1)

          // Vertical centre divider
          sel.append('line')
            .attr('x1', 0).attr('x2', 0)
            .attr('y1', divY).attr('y2', halfH - 4)
            .attr('stroke', pal.joinDivider).attr('stroke-width', 1)

          const colHeaderY = divY + 11
          const colY0      = divY + 22

          // Section labels
          sel.append('text').attr('x', -JOIN_W/4).attr('y', colHeaderY)
            .attr('text-anchor', 'middle').attr('fill', pal.joinSectionLabel)
            .attr('font-size', 8).attr('font-weight', '600').attr('font-family', 'monospace')
            .text((meta.leftLabel || '').toUpperCase().slice(0, 14))
          sel.append('text').attr('x', JOIN_W/4).attr('y', colHeaderY)
            .attr('text-anchor', 'middle').attr('fill', pal.joinSectionLabel)
            .attr('font-size', 8).attr('font-weight', '600').attr('font-family', 'monospace')
            .text((meta.rightLabel || '').toUpperCase().slice(0, 14))

          // Left columns
          meta.leftCols.slice(0, MAX_JOIN_COLS).forEach((col, i) => {
            const y = colY0 + i * COL_ROW_H
            const kind = colKindInline(col, meta.leftLabel)
            const dot  = kind === 'pk' ? '#d9a441' : kind === 'fk' ? '#4d82c8' : pal.neutralDot
            sel.append('text').attr('x', -JOIN_W/2 + 8).attr('y', y)
              .attr('fill', dot).attr('font-size', 7).attr('font-family', 'monospace').text('●')
            sel.append('text').attr('x', -JOIN_W/2 + 18).attr('y', y)
              .attr('fill', pal.joinColText).attr('font-size', 8).attr('font-family', 'monospace')
              .text(col.length > 14 ? col.slice(0, 13) + '…' : col)
          })
          if (meta.leftCols.length > MAX_JOIN_COLS) {
            sel.append('text').attr('x', -JOIN_W/2 + 8).attr('y', colY0 + MAX_JOIN_COLS * COL_ROW_H)
              .attr('fill', pal.joinMoreText).attr('font-size', 8).attr('font-family', 'monospace')
              .text(`+${meta.leftCols.length - MAX_JOIN_COLS} more`)
          }

          // Right columns
          meta.rightCols.slice(0, MAX_JOIN_COLS).forEach((col, i) => {
            const y = colY0 + i * COL_ROW_H
            const kind = colKindInline(col, meta.rightLabel)
            const dot  = kind === 'pk' ? '#d9a441' : kind === 'fk' ? '#4d82c8' : pal.neutralDot
            sel.append('text').attr('x', 4).attr('y', y)
              .attr('fill', dot).attr('font-size', 7).attr('font-family', 'monospace').text('●')
            sel.append('text').attr('x', 14).attr('y', y)
              .attr('fill', pal.joinColText).attr('font-size', 8).attr('font-family', 'monospace')
              .text(col.length > 14 ? col.slice(0, 13) + '…' : col)
          })
          if (meta.rightCols.length > MAX_JOIN_COLS) {
            sel.append('text').attr('x', 4).attr('y', colY0 + MAX_JOIN_COLS * COL_ROW_H)
              .attr('fill', pal.joinMoreText).attr('font-size', 8).attr('font-family', 'monospace')
              .text(`+${meta.rightCols.length - MAX_JOIN_COLS} more`)
          }
        }
      }
    }
  })

  // Zoom + pan
  const zoom = d3.zoom().scaleExtent([0.15, 3])
    .on('zoom', ev => {
      g.attr('transform', ev.transform)
      onZoom(ev.transform.k)
    })
  svg.call(zoom)

  // Auto-fit after paint
  setTimeout(() => {
    const bbox = g.node()?.getBBox()
    if (!bbox || !bbox.width) return
    const pad = 56
    const scale = Math.min((W - pad * 2) / bbox.width, (H - pad * 2) / bbox.height, 1.3)
    const tx = (W - bbox.width * scale) / 2 - bbox.x * scale
    const ty = (H - bbox.height * scale) / 2 - bbox.y * scale
    const fit = d3.zoomIdentity.translate(tx, ty).scale(scale)
    svg.call(zoom.transform, fit)
    onZoom(scale)
    onFit?.(fit)
  }, 30)

  return { zoom, svg }
}

// ── Complexity ────────────────────────────────────────────────────────

function ComplexityMeter({ complexity }) {
  return (
    <div className="complexity-meter">
      <div className="right-section__label">Complexity</div>
      {complexity ? (
        <div className="complexity-body">
          <span className={`complexity-badge badge-${complexity.level.toLowerCase()}`}>
            {complexity.level}
          </span>
          <span className="complexity-score">Score {complexity.score.toFixed(1)}</span>
          <div className="complexity-details">
            <span>Joins <strong>{complexity.joins}</strong></span>
            <span>Agg <strong>{complexity.aggregations}</strong></span>
            <span>Sub <strong>{complexity.subqueries}</strong></span>
          </div>
        </div>
      ) : (
        <span className="complexity-score">Write a query to analyze</span>
      )}
    </div>
  )
}

// ── Table info card (ERD click) ───────────────────────────────────────

function colKind(colName, tableName) {
  const name = colName.toLowerCase()
  const tbl = (tableName || '').toLowerCase()
  // Naive singularisation: customers→customer, orders→order, categories→category
  const singular = tbl.endsWith('ies')
    ? tbl.slice(0, -3) + 'y'
    : tbl.endsWith('ses') || tbl.endsWith('xes')
      ? tbl.slice(0, -2)
      : tbl.endsWith('s')
        ? tbl.slice(0, -1)
        : tbl
  if (name === 'id' || name === `${tbl}_id` || name === `${singular}_id`) return 'pk'
  if (name.endsWith('_id')) return 'fk'
  return null
}

export function TableInfoCard({ table, onClose }) {
  const cols = table.columns || []
  const [legend, setLegend] = useState(false)
  const tableName = table.name || table.label || ''
  const isInferred = !!table.isInferred
  const isCTE = !!table.isCTE

  const metaLabel = isInferred
    ? `${cols.length} col${cols.length !== 1 ? 's' : ''} · ${isCTE ? 'CTE' : 'inferred'}`
    : `${table.rows ?? 0} rows · ${cols.length} cols`

  return (
    <div className="table-info-card">
      <div className="table-info-card__header">
        <div className="table-info-card__title">
          <span className="table-info-card__name">{tableName}</span>
          <span className="table-info-card__meta">{metaLabel}</span>
        </div>
        <div className="table-info-card__actions">
          <button
            className={`tic-info-btn${legend ? ' tic-info-btn--active' : ''}`}
            onClick={() => setLegend(v => !v)}
            title="Show key legend"
          >i</button>
          <button className="table-info-card__close" onClick={onClose}>×</button>
        </div>
      </div>

      {legend && (
        <div className="tic-legend">
          <span className="tic-legend__item tic-legend__item--pk">PK — Primary Key</span>
          <span className="tic-legend__item tic-legend__item--fk">FK — Foreign Key</span>
        </div>
      )}

      <div className="table-info-card__cols">
        {cols.map((col, i) => {
          const kind = colKind(col.name, tableName)
          return (
            <div key={i} className={`col-info-row${kind ? ` col-info-row--${kind}` : ''}`}>
              <span className="col-info-name">{col.name}</span>
              <span className="col-info-type">{col.type || 'TEXT'}</span>
            </div>
          )
        })}
        {cols.length === 0 && !isInferred && (
          <p className="muted-text" style={{ margin: '6px 0', fontSize: 11 }}>
            Upload a CSV to see columns
          </p>
        )}
        {cols.length === 0 && isInferred && (
          <p className="muted-text" style={{ margin: '6px 0', fontSize: 11 }}>
            No column references found in query
          </p>
        )}
      </div>

      {isInferred && (
        <div className="simulated-note">
          Inferred from query — upload CSV for actual schema &amp; row count
        </div>
      )}
    </div>
  )
}

// ── Results table ─────────────────────────────────────────────────────

function ResultTable({ columns, rows }) {
  if (!columns.length) return <p className="muted-text">No results</p>
  return (
    <div className="table-scroll">
      <table className="result-table">
        <thead>
          <tr>{columns.map(c => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => (
                <td key={j}>{cell ?? <span className="null-val">NULL</span>}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
