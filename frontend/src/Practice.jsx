import React, { useState, useEffect, useRef } from 'react'
import { PipelineView, ERDView, TableInfoCard } from './App.jsx'
import SqlEditor from './SqlEditor.jsx'
import { useAuth } from './AuthContext.jsx'
import { supabase } from './supabase.js'
import { useTheme } from './ThemeContext.jsx'

const API = ''

const CHAPTER_LIST = [
  { id: 1, title: 'SQL Foundations',         subtitle: 'SELECT, WHERE, ORDER BY',   available: true },
  { id: 2, title: 'Aggregations & Grouping', subtitle: 'COUNT, SUM, GROUP BY, HAVING', available: true },
  { id: 3, title: 'JOINs & Relationships',    subtitle: 'Keys, INNER JOIN, LEFT JOIN', available: true },
  { id: 4, title: 'Subqueries & CTEs',        subtitle: 'IN, EXISTS, WITH',          available: true },
  { id: 5, title: 'Window Functions',         subtitle: 'OVER, PARTITION, RANK',     available: true },
  { id: 6, title: 'Query Optimization',       subtitle: 'Indexes, EXPLAIN, plans',   available: false },
  { id: 7, title: 'Advanced Patterns',        subtitle: 'Pivots, recursion, JSON',   available: false },
]

// ── Helpers ────────────────────────────────────────────────────────────

function parseMarkdown(text) {
  const parts = []
  const re = /\*\*(.+?)\*\*|`(.+?)`/g
  let last = 0, m
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    if (m[1]) parts.push(<strong key={m.index}>{m[1]}</strong>)
    if (m[2]) parts.push(<code key={m.index} className="lab-inline-code">{m[2]}</code>)
    last = re.lastIndex
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function getProgress() {
  try { return JSON.parse(localStorage.getItem('sqllab_progress') || '{}') } catch { return {} }
}
function markDone(id) {
  const p = getProgress(); p[id] = true
  localStorage.setItem('sqllab_progress', JSON.stringify(p))
}

// ── Chapter sidebar ────────────────────────────────────────────────────

function ChapterSidebar({ activeChapterId, onSelect }) {
  return (
    <aside className="lab-ch-sidebar">
      <div className="lab-ch-sidebar__header">
        <span className="lab-ch-sidebar__logo">SQL Lab</span>
        <span className="lab-ch-sidebar__tagline">Practice by chapter</span>
      </div>
      <nav className="lab-ch-sidebar__nav">
        {CHAPTER_LIST.map(ch => (
          <button
            key={ch.id}
            className={[
              'lab-ch-item',
              ch.available && activeChapterId === ch.id ? 'lab-ch-item--active' : '',
              !ch.available ? 'lab-ch-item--wip' : '',
            ].filter(Boolean).join(' ')}
            onClick={() => ch.available && onSelect(ch.id)}
            disabled={!ch.available}
            title={!ch.available ? 'Coming soon' : ch.title}
          >
            <span className="lab-ch-item__num">{String(ch.id).padStart(2, '0')}</span>
            <span className="lab-ch-item__body">
              <span className="lab-ch-item__title">{ch.title}</span>
              <span className="lab-ch-item__sub">{ch.subtitle}</span>
            </span>
            {!ch.available
              ? <span className="lab-ch-item__wip">WIP</span>
              : ch.id === activeChapterId
                ? <span className="lab-ch-item__arrow">›</span>
                : null
            }
          </button>
        ))}
      </nav>
    </aside>
  )
}

// ── Main component ─────────────────────────────────────────────────────

export default function PracticePage({ onExerciseChange }) {
  const { user } = useAuth()
  const [chapters, setChapters] = useState([])
  const [loading, setLoading] = useState(true)
  const [activeChapterId, setActiveChapterId] = useState(1)
  const [view, setView] = useState('overview')
  const [activeLevelIdx, setActiveLevelIdx] = useState(0)
  const [activeExIdx, setActiveExIdx] = useState(0)
  const [progress, setProgress] = useState(getProgress)

  useEffect(() => {
    fetch(`${API}/api/practice/chapters`)
      .then(r => r.json())
      .then(data => { setChapters(data); setLoading(false) })
      .catch(() => setLoading(false))
  }, [])

  // Load Supabase progress when user logs in, revert to localStorage when logged out
  useEffect(() => {
    if (!user || !supabase) {
      setProgress(getProgress())
      return
    }
    supabase
      .from('user_progress')
      .select('exercise_id')
      .eq('user_id', user.id)
      .then(({ data }) => {
        if (data) {
          const p = {}
          data.forEach(row => { p[row.exercise_id] = true })
          setProgress(p)
        }
      })
  }, [user])

  const chapter = chapters.find(c => c.id === `chapter_${activeChapterId}`) || chapters[0]

  // Keep the chatbot informed about whichever exercise is currently open, so
  // "how do I solve this?" style questions have something to work with.
  useEffect(() => {
    if (!onExerciseChange) return
    if (view !== 'exercise' || !chapter) { onExerciseChange(null); return }
    const level = chapter.levels[activeLevelIdx]
    const exercise = level?.exercises[activeExIdx]
    if (!exercise) { onExerciseChange(null); return }
    onExerciseChange({
      chapterTitle: chapter.title,
      levelTitle: level.title,
      exerciseTitle: exercise.title,
      description: exercise.description,
      hint: exercise.hint,
      tables: (chapter.schema_info?.tables || []).map(t => ({
        name: t.name,
        columns: (t.columns_detail || []).map(([col, type]) => `${col} ${type}`),
      })),
    })
  }, [view, chapter, activeLevelIdx, activeExIdx, onExerciseChange])

  // Clear chatbot context when leaving the SQL Lab entirely
  useEffect(() => () => onExerciseChange?.(null), [onExerciseChange])

  function openLevel(levelIdx, exIdx = 0) {
    setActiveLevelIdx(levelIdx)
    setActiveExIdx(exIdx)
    setView('exercise')
  }

  async function completedExercise(id) {
    markDone(id)
    setProgress(p => ({ ...p, [id]: true }))

    if (user && supabase) {
      await supabase.from('user_progress').upsert(
        { user_id: user.id, exercise_id: id },
        { onConflict: 'user_id,exercise_id' }
      )
    }
  }

  function handleChapterSelect(id) {
    setActiveChapterId(id)
    setView('overview')
  }

  const mainContent = () => {
    if (loading) return <div className="lab-loading">Loading SQL Lab…</div>
    if (!chapter) return <div className="lab-loading">Could not load chapters.</div>

    if (view === 'overview') {
      return (
        <ChapterOverview
          chapter={chapter}
          progress={progress}
          onStartLevel={openLevel}
        />
      )
    }

    const level = chapter.levels[activeLevelIdx]
    const exercise = level.exercises[activeExIdx]

    return (
      <ExerciseView
        chapter={chapter}
        level={level}
        exercise={exercise}
        levelIdx={activeLevelIdx}
        exIdx={activeExIdx}
        totalEx={level.exercises.length}
        progress={progress}
        onBack={() => setView('overview')}
        onNav={(li, ei) => { setActiveLevelIdx(li); setActiveExIdx(ei) }}
        onComplete={completedExercise}
      />
    )
  }

  return (
    <div className="lab-page">
      <ChapterSidebar
        activeChapterId={activeChapterId}
        onSelect={handleChapterSelect}
      />
      <div className="lab-page__content">
        {mainContent()}
      </div>
    </div>
  )
}

// ── Chapter overview ───────────────────────────────────────────────────

function ChapterOverview({ chapter, progress, onStartLevel }) {
  const totalEx = chapter.levels.reduce((s, l) => s + l.exercises.length, 0)
  const doneCount = chapter.levels.reduce((s, l) =>
    s + l.exercises.filter(e => progress[e.id]).length, 0)

  const [chapterTag, chapterTitle] = chapter.title.includes(': ')
    ? chapter.title.split(/:\s+/, 2)
    : ['', chapter.title]

  return (
    <div className="lab-overview">

      <div className="lab-overview__head">
        <div className="lab-overview__meta">
          {chapterTag && <span className="lab-chapter-tag">{chapterTag}</span>}
          <h1 className="lab-overview__title">{chapterTitle}</h1>
          <p className="lab-overview__goal">{chapter.goal}</p>
        </div>
        <div className="lab-overview__progress-wrap">
          <div className="lab-progress-ring">
            <span className="lab-progress-ring__num">{doneCount}</span>
            <span className="lab-progress-ring__den">/ {totalEx}</span>
          </div>
          <div className="lab-progress-ring__label">completed</div>
        </div>
      </div>

      <div className="lab-overview__section-label">Focus Areas & Practice Structure</div>
      <div className="lab-level-grid">
        {chapter.levels.map((lv, li) => {
          const done = lv.exercises.filter(e => progress[e.id]).length
          const total = lv.exercises.length
          const pct = Math.round((done / total) * 100)
          return (
            <div key={lv.id} className="lab-level-card" onClick={() => onStartLevel(li)}>
              <div className="lab-level-card__num">Level {lv.number}</div>
              <div className="lab-level-card__title">{lv.title}</div>
              <div className="lab-level-card__focus">{lv.focus}</div>
              <div className="lab-level-card__footer">
                <span className="lab-level-card__target">{lv.target}</span>
                <span className="lab-level-card__done">{done}/{total}</span>
              </div>
              <div className="lab-level-card__bar">
                <div className="lab-level-card__bar-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )
        })}
      </div>

      <div className="lab-overview__section-label" style={{ marginTop: 28 }}>
        {chapter.schema_info.tables.length > 1 ? 'Available Tables' : 'Available Table'}
      </div>
      {chapter.schema_info.tables.map(t => (
        <div className="lab-schema-box" key={t.name} style={{ marginBottom: 8 }}>
          <span className="lab-schema-box__table">{t.name}</span>
          <span className="lab-schema-box__cols">
            {t.columns_detail.map(([name]) => name).join(' · ')}
          </span>
        </div>
      ))}
      <div className="lab-schema-box__note">{chapter.schema_info.note}</div>

      <div className="lab-overview__section-label" style={{ marginTop: 28 }}>What to Focus On</div>
      <ul className="lab-focus-list">
        {chapter.focus_tips.map((tip, i) => (
          <li key={i} className="lab-focus-list__item">{tip}</li>
        ))}
      </ul>

    </div>
  )
}

// ── Exercise view — LeetCode layout ───────────────────────────────────

function ExerciseView({
  chapter, level, exercise, levelIdx, exIdx,
  totalEx, progress, onBack, onNav, onComplete,
}) {
  const [sql, setSql] = useState('')
  const [editorFontSize, setEditorFontSize] = useState(12)
  const [selectedTable, setSelectedTable] = useState(null)
  const [showHint, setShowHint] = useState(false)
  const [result, setResult] = useState(null)
  const [running, setRunning] = useState(false)
  const [parseData, setParseData] = useState(null)
  const [leftTab, setLeftTab] = useState('desc')
  const parseTimerRef = useRef(null)
  const { theme } = useTheme()

  const schemaInfo = chapter.schema_info
  const practiceTables = schemaInfo.tables.map(t => ({
    name: t.name,
    rows: t.rows,
    columns: t.columns_detail.map(([name, type]) => ({ name, type })),
  }))

  // Reset on exercise change
  useEffect(() => {
    setSql('')
    setResult(null)
    setShowHint(false)
    setParseData(null)
    setLeftTab('desc')
  }, [exercise.id])

  // Auto-parse as user types — keeps ERD/Pipeline live (same 400ms debounce as main Visualizer)
  // Only clears parseData when the editor is fully empty; stale data stays while mid-typing so ERD never flashes blank.
  useEffect(() => {
    if (!sql.trim()) { setParseData(null); return }
    clearTimeout(parseTimerRef.current)
    parseTimerRef.current = setTimeout(async () => {
      try {
        const fd = new FormData()
        fd.append('sql', sql)
        const res = await fetch(`${API}/api/parse`, { method: 'POST', body: fd })
        const pd = await res.json()
        if (pd.stages) setParseData(pd)
      } catch {}
    }, 400)
    return () => clearTimeout(parseTimerRef.current)
  }, [sql])

  async function runCheck() {
    if (!sql.trim()) return
    setRunning(true)
    setResult(null)

    const checkFd = new FormData()
    checkFd.append('exercise_id', exercise.id)
    checkFd.append('user_sql', sql)

    try {
      const res = await fetch(`${API}/api/practice/check`, { method: 'POST', body: checkFd })
      const data = await res.json()
      setResult(data)
      if (data.correct) onComplete(exercise.id)
    } catch {
      setResult({ correct: false, message: 'Network error — is the server running?', error: true })
    } finally {
      setRunning(false)
    }
  }

  function goNext() {
    if (exIdx < totalEx - 1) onNav(levelIdx, exIdx + 1)
    else if (levelIdx < chapter.levels.length - 1) onNav(levelIdx + 1, 0)
  }

  function goPrev() {
    if (exIdx > 0) onNav(levelIdx, exIdx - 1)
    else if (levelIdx > 0) {
      const prevLevel = chapter.levels[levelIdx - 1]
      onNav(levelIdx - 1, prevLevel.exercises.length - 1)
    }
  }

  const isFirst = levelIdx === 0 && exIdx === 0
  const isLast = levelIdx === chapter.levels.length - 1 && exIdx === totalEx - 1
  const isDone = progress[exercise.id]

  const globalPos = chapter.levels.slice(0, levelIdx).reduce((s, l) => s + l.exercises.length, 0) + exIdx + 1
  const globalTotal = chapter.levels.reduce((s, l) => s + l.exercises.length, 0)

  return (
    <div className="lab-lc">

      {/* Top bar */}
      <div className="lab-lc__topbar">
        <button className="lab-lc__back" onClick={onBack}>← Overview</button>
        <span className="lab-lc__crumb">{level.title}</span>
        <div className="lab-lc__nav">
          <button className="lab-lc__nav-btn" onClick={goPrev} disabled={isFirst}>←</button>
          <span className="lab-lc__nav-pos">{globalPos} / {globalTotal}</span>
          <button className="lab-lc__nav-btn" onClick={goNext} disabled={isLast}>→</button>
        </div>
      </div>

      {/* Two-column body */}
      <div className="lab-lc__body">

        {/* ── Left: description / ERD / Pipeline ── */}
        <div className="lab-lc__left">

          {/* Tab strip */}
          <div className="lab-lc__tabs">
            <button
              className={`lab-lc__tab${leftTab === 'desc' ? ' lab-lc__tab--active' : ''}`}
              onClick={() => setLeftTab('desc')}
            >Description</button>
            <button
              className={`lab-lc__tab${leftTab === 'erd' ? ' lab-lc__tab--active' : ''}`}
              onClick={() => setLeftTab('erd')}
            >ERD</button>
            <button
              className={`lab-lc__tab${leftTab === 'pipeline' ? ' lab-lc__tab--active' : ''}`}
              onClick={() => setLeftTab('pipeline')}
            >Pipeline</button>
          </div>

          {/* Content area */}
          <div className={`lab-lc__left-content${leftTab !== 'desc' ? ' lab-lc__left-content--viz' : ''}`}>

            {/* Description */}
            {leftTab === 'desc' && (
              <div className="lab-lc__desc">

                <div className="lab-lc__ex-meta">
                  <span className="lab-lc__level-badge">Level {level.number}</span>
                  {isDone && <span className="lab-lc__solved-badge">✓ Solved</span>}
                </div>
                <h2 className="lab-lc__ex-title">{exercise.title}</h2>

                {/* Schema */}
                {schemaInfo.tables.map(t => (
                  <div key={t.name} style={{ marginBottom: 16 }}>
                    <div className="lab-lc__section-label">Table: <code className="lab-inline-code">{t.name}</code></div>
                    <table className="lab-lc__schema-table">
                      <thead>
                        <tr>
                          <th>Column Name</th>
                          <th>Type</th>
                          <th>Description</th>
                        </tr>
                      </thead>
                      <tbody>
                        {t.columns_detail.map(([col, type, desc]) => (
                          <tr key={col}>
                            <td><code className="lab-inline-code">{col}</code></td>
                            <td className="lab-lc__schema-type">{type}</td>
                            <td className="lab-lc__schema-desc">{desc}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}

                {/* Problem */}
                <div className="lab-lc__section-label" style={{ marginTop: 20 }}>Problem</div>
                <p className="lab-lc__problem-text">{parseMarkdown(exercise.description)}</p>

                {/* Example output */}
                {exercise.example && (
                  <div className="lab-lc__example">
                    <div className="lab-lc__section-label">Example Output</div>
                    <MiniTable
                      columns={exercise.example.columns}
                      rows={exercise.example.rows}
                      total={exercise.example.rows.length}
                    />
                    {exercise.example.note && (
                      <div className="lab-mini-table__more" style={{ marginTop: 6 }}>{exercise.example.note}</div>
                    )}
                  </div>
                )}

                {/* Hint */}
                <div className="lab-lc__hint-row">
                  <button className="lab-btn-hint" onClick={() => setShowHint(v => !v)}>
                    {showHint ? 'Hide Hint' : 'Show Hint'}
                  </button>
                </div>
                {showHint && (
                  <div className="lab-hint">
                    <span className="lab-hint__icon">💡</span>
                    {exercise.hint}
                  </div>
                )}

              </div>
            )}

            {/* ERD */}
            {leftTab === 'erd' && (
              <div className="lab-lc__viz-overlay">
                {parseData
                  ? <>
                      <ERDView
                        key={parseData.graph?.nodes?.map(n => n.label).sort().join(',') ?? ''}
                        parseGraph={parseData.graph}
                        aggs={parseData.aggs}
                        windows={parseData.windows}
                        uploadedTables={practiceTables}
                        onTableSelect={setSelectedTable}
                      />
                      {selectedTable && (
                        <div className="lab-erd-table-card">
                          <TableInfoCard table={selectedTable} onClose={() => setSelectedTable(null)} />
                        </div>
                      )}
                    </>
                  : <VizEmpty type="ERD diagram" />
                }
              </div>
            )}

            {/* Pipeline */}
            {leftTab === 'pipeline' && (
              <div className="lab-lc__viz-overlay">
                {parseData
                  ? <div className="lab-lc__pipeline-scroll">
                      <PipelineView
                        stages={parseData.stages}
                        aggs={parseData.aggs}
                        ctes={parseData.ctes}
                        windows={parseData.windows}
                        highlightIdx={-1}
                        animating={false}
                      />
                    </div>
                  : <VizEmpty type="execution pipeline" />
                }
              </div>
            )}

          </div>
        </div>

        {/* ── Right: editor + output ── */}
        <div className="lab-lc__right">

          {/* Editor */}
          <div className="lab-lc__editor-wrap">
            <div className="lab-lc__editor-bar">
              <span className="lab-lc__editor-lang">SQL</span>
              <div className="editor-font-controls">
                <button className="editor-font-btn" onClick={() => setEditorFontSize(s => Math.max(10, s - 1))} title="Decrease font size">A−</button>
                <span className="editor-font-size">{editorFontSize}px</span>
                <button className="editor-font-btn" onClick={() => setEditorFontSize(s => Math.min(20, s + 1))} title="Increase font size">A+</button>
              </div>
            </div>
            <SqlEditor
              value={sql}
              onChange={val => setSql(val)}
              placeholder="/* Write your SQL query here */"
              className="lab-lc__editor"
              onCtrlEnter={runCheck}
              fontSize={editorFontSize}
              theme={theme}
            />
          </div>

          {/* Output */}
          <div className="lab-lc__output">
            <div className="lab-lc__output-bar">
              <span className="lab-lc__output-label">Output</span>
              <div className="lab-lc__output-actions">
                <span className="lab-shortcut-note">Ctrl + Enter</span>
                {isDone && !isLast && (
                  <button className="lab-btn-next" onClick={goNext}>Next →</button>
                )}
                <button
                  className="lab-btn-run"
                  onClick={runCheck}
                  disabled={running || !sql.trim()}
                >
                  {running ? 'Checking…' : 'Run Query'}
                </button>
              </div>
            </div>
            <div className="lab-lc__output-content">
              {!result
                ? <div className="lab-lc__output-empty">You must run your query first</div>
                : <ResultFeedback result={result} />
              }
            </div>
          </div>

        </div>
      </div>
    </div>
  )
}

function VizEmpty({ type }) {
  return (
    <div className="lab-lc__viz-empty">
      <div className="lab-lc__viz-empty-icon">⬡</div>
      <p>Write a query on the right to visualize the {type}</p>
    </div>
  )
}

// ── Result feedback ────────────────────────────────────────────────────

function MiniTable({ columns, rows, total }) {
  if (!columns || columns.length === 0) return null
  return (
    <div className="lab-mini-table-wrap">
      <table className="lab-mini-table">
        <thead>
          <tr>{columns.map(c => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>{row.map((v, j) => (
              <td key={j} className={v === null ? 'lab-null' : ''}>{v === null ? 'NULL' : String(v)}</td>
            ))}</tr>
          ))}
        </tbody>
      </table>
      {total > rows.length && (
        <div className="lab-mini-table__more">…and {total - rows.length} more rows</div>
      )}
    </div>
  )
}

function ResultFeedback({ result }) {
  if (result.error) {
    return (
      <div className="lab-feedback lab-feedback--error">
        <div className="lab-feedback__icon">⚠</div>
        <div className="lab-feedback__message">{result.message}</div>
      </div>
    )
  }

  if (result.correct) {
    return (
      <div className="lab-feedback lab-feedback--correct">
        <div className="lab-feedback__icon">✓</div>
        <div>
          <div className="lab-feedback__message">{result.message}</div>
          <div className="lab-feedback__sub">Your result</div>
          <MiniTable {...result.user_result} />
        </div>
      </div>
    )
  }

  return (
    <div className="lab-feedback lab-feedback--wrong">
      <div className="lab-feedback__icon">✗</div>
      <div style={{ width: '100%' }}>
        <div className="lab-feedback__message">{result.message}</div>
        <div className="lab-feedback__cols">
          <div className="lab-feedback__col">
            <div className="lab-feedback__sub">Your output</div>
            <MiniTable {...result.user_result} />
          </div>
          {result.expected_result && (
            <div className="lab-feedback__col">
              <div className="lab-feedback__sub">Expected output</div>
              <MiniTable {...result.expected_result} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
