import React, { useState, useRef, useEffect } from 'react'

const SYSTEM_HINT = `You are an SQL teaching assistant embedded in QueryViz, an interactive SQL learning tool.
Answer SQL questions clearly and concisely. When explaining concepts, use short examples.
Format SQL code inside triple-backtick sql blocks. Keep replies focused and educational.`

function renderMessage(text) {
  // Render ```sql ... ``` blocks as <pre><code>, rest as plain text
  const parts = text.split(/(```[\s\S]*?```)/g)
  return parts.map((part, i) => {
    if (part.startsWith('```')) {
      const code = part.replace(/^```[a-z]*\n?/, '').replace(/```$/, '')
      return <pre key={i} className="chat-code"><code>{code.trim()}</code></pre>
    }
    return <span key={i} style={{ whiteSpace: 'pre-wrap' }}>{part}</span>
  })
}

export default function ChatBot({ exerciseContext } = {}) {
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState([
    { role: 'bot', text: 'Hi! Ask me anything about SQL — concepts, syntax, query help, or best practices.' }
  ])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const bottomRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    if (open) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
      inputRef.current?.focus()
    }
  }, [open, messages])

  async function send() {
    const text = input.trim()
    if (!text || loading) return
    setInput('')
    const next = [...messages, { role: 'user', text }]
    setMessages(next)
    setLoading(true)
    try {
      const history = next
        .slice(1)
        .map(m => ({ role: m.role === 'user' ? 'user' : 'model', text: m.text }))
      const fd = new FormData()
      fd.append('message', text)
      fd.append('history', JSON.stringify(history.slice(0, -1)))
      if (exerciseContext) fd.append('exercise_context', JSON.stringify(exerciseContext))
      const res = await fetch('/api/chat', { method: 'POST', body: fd })
      const data = await res.json()
      setMessages(prev => [...prev, { role: 'bot', text: data.reply || 'Sorry, I could not get a response.' }])
    } catch {
      setMessages(prev => [...prev, { role: 'bot', text: 'Connection error. Please try again.' }])
    } finally {
      setLoading(false)
    }
  }

  function onKey(e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
  }

  return (
    <>
      <button className={`chatbot-toggle${open ? ' active' : ''}`} onClick={() => setOpen(o => !o)} title="SQL Assistant">
        {open
          ? <svg width="18" height="18" viewBox="0 0 18 18" fill="none"><path d="M2 2l14 14M16 2L2 16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"/></svg>
          : <svg width="20" height="20" viewBox="0 0 20 20" fill="none"><path d="M2 4a2 2 0 012-2h12a2 2 0 012 2v8a2 2 0 01-2 2H6l-4 4V4z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/><path d="M6 7h8M6 10h5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>}
        {!open && <span className="chatbot-badge">SQL AI</span>}
      </button>

      {open && (
        <div className="chatbot-panel">
          <div className="chatbot-header">
            <span className="chatbot-title">
              <svg width="14" height="14" viewBox="0 0 20 20" fill="none" style={{marginRight:6,opacity:0.7}}>
                <path d="M2 4a2 2 0 012-2h12a2 2 0 012 2v8a2 2 0 01-2 2H6l-4 4V4z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/>
              </svg>
              SQL Assistant
            </span>
            <span className="chatbot-model">Gemini Flash</span>
          </div>

          {exerciseContext && (
            <div className="chatbot-context-chip" title={exerciseContext.description}>
              Helping with: {exerciseContext.exerciseTitle}
            </div>
          )}

          <div className="chatbot-messages">
            {messages.map((m, i) => (
              <div key={i} className={`chat-msg ${m.role}`}>
                {m.role === 'bot' && <div className="chat-avatar">AI</div>}
                <div className="chat-bubble">{renderMessage(m.text)}</div>
              </div>
            ))}
            {loading && (
              <div className="chat-msg bot">
                <div className="chat-avatar">AI</div>
                <div className="chat-bubble chat-typing">
                  <span/><span/><span/>
                </div>
              </div>
            )}
            <div ref={bottomRef}/>
          </div>

          <div className="chatbot-input-row">
            <textarea
              ref={inputRef}
              className="chatbot-input"
              placeholder={exerciseContext ? 'Ask about this exercise, or any SQL question…' : 'Ask an SQL question…'}
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={onKey}
              rows={1}
            />
            <button className="chatbot-send" onClick={send} disabled={!input.trim() || loading}>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                <path d="M3 10L17 3l-7 7 7 7-14-7z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
      )}
    </>
  )
}
