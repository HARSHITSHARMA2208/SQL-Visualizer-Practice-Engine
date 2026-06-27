import { useMemo } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { sql } from '@codemirror/lang-sql'
import { EditorView, keymap } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'

const sqlColors = EditorView.theme({
  '&': { background: 'transparent', color: '#e8dcc8', height: '100%' },
  '.cm-content':          { padding: '0', caretColor: '#d9a441', lineHeight: '1.75' },
  '.cm-line':             { padding: '0' },
  '.cm-focused':          { outline: 'none' },
  '.cm-cursor':           { borderLeftColor: '#d9a441', borderLeftWidth: '2px' },
  '.cm-selectionBackground':              { background: 'rgba(217,164,65,0.18) !important' },
  '&.cm-focused .cm-selectionBackground':{ background: 'rgba(217,164,65,0.22) !important' },
  '.cm-gutters': {
    background: '#0b0c0d', color: '#48515e', border: 'none',
    borderRight: '1px solid #1c2430', minWidth: '42px',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 6px', minWidth: '32px' },
  '.cm-activeLineGutter': { background: 'rgba(217,164,65,0.07)', color: '#8a929e' },
  '.cm-activeLine':       { background: 'rgba(217,164,65,0.05)' },
  '.cm-matchingBracket':  { background: 'rgba(217,164,65,0.25)', color: '#ffd080 !important', fontWeight: 'bold' },
  '.cm-placeholder':      { color: '#3a4252' },
  '.cm-scroller':         { fontFamily: "'JetBrains Mono','Fira Code','Cascadia Code',monospace" },
})

const sqlHighlight = HighlightStyle.define([
  { tag: t.keyword,         color: '#569CD6', fontWeight: 'bold' },
  { tag: t.operatorKeyword, color: '#C586C0', fontWeight: 'bold' },
  { tag: t.logicOperator,   color: '#C586C0' },
  { tag: t.compareOperator, color: '#D4D4D4' },
  { tag: t.operator,        color: '#D4D4D4' },
  { tag: t.string,          color: '#CE9178' },
  { tag: t.number,          color: '#B5CEA8' },
  { tag: t.integer,         color: '#B5CEA8' },
  { tag: t.float,           color: '#B5CEA8' },
  { tag: t.comment,         color: '#6A9955', fontStyle: 'italic' },
  { tag: t.lineComment,     color: '#6A9955', fontStyle: 'italic' },
  { tag: t.blockComment,    color: '#6A9955', fontStyle: 'italic' },
  { tag: t.name,            color: '#E8E8E8' },
  { tag: t.variableName,    color: '#E8E8E8' },
  { tag: t.propertyName,    color: '#E8E8E8' },
  { tag: t.typeName,        color: '#4EC9B0' },
  { tag: t.punctuation,     color: '#808080' },
  { tag: t.separator,       color: '#808080' },
  { tag: t.bool,            color: '#569CD6' },
  { tag: t.null,            color: '#569CD6' },
  { tag: t.paren,           color: '#D4D4D4' },
])

const syntaxExt = syntaxHighlighting(sqlHighlight)

export default function SqlEditor({ value, onChange, onCtrlEnter, placeholder, className, style, fontSize = 12 }) {
  const extensions = useMemo(() => {
    const fontExt = EditorView.theme({
      '&': { fontSize: `${fontSize}px` },
    })
    const base = [sql(), sqlColors, fontExt, syntaxExt]
    if (!onCtrlEnter) return base
    return [
      ...base,
      keymap.of([{ key: 'Ctrl-Enter', mac: 'Cmd-Enter', run() { onCtrlEnter(); return true } }]),
    ]
  }, [fontSize, onCtrlEnter])

  return (
    <CodeMirror
      value={value}
      extensions={extensions}
      onChange={onChange}
      placeholder={placeholder}
      basicSetup={{
        lineNumbers: true,
        highlightActiveLineGutter: true,
        highlightActiveLine: true,
        foldGutter: false,
        dropCursor: false,
        allowMultipleSelections: false,
        indentOnInput: true,
        bracketMatching: true,
        closeBrackets: true,
        autocompletion: false,
        rectangularSelection: false,
        crosshairCursor: false,
        highlightSelectionMatches: true,
        searchKeymap: false,
        tabSize: 2,
      }}
      className={className}
      style={style}
      theme="none"
      height="100%"
      indentWithTab={false}
    />
  )
}
