import React, { useState } from 'react'
import { supabase } from './supabase'

export default function AuthModal({ onClose }) {
  const [tab, setTab]       = useState('signin')  // 'signin' | 'signup'
  const [email, setEmail]   = useState('')
  const [pass, setPass]     = useState('')
  const [error, setError]   = useState('')
  const [msg, setMsg]       = useState('')
  const [busy, setBusy]     = useState(false)

  async function handleSubmit(e) {
    e.preventDefault()
    if (!supabase) return
    setError(''); setMsg(''); setBusy(true)

    try {
      if (tab === 'signup') {
        const { error: err } = await supabase.auth.signUp({ email, password: pass })
        if (err) throw err
        setMsg('Check your email for a confirmation link.')
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({ email, password: pass })
        if (err) throw err
        onClose()
      }
    } catch (err) {
      setError(err.message || 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="auth-modal">

        <div className="auth-modal__header">
          <span className="auth-modal__title">SQL Visualizer</span>
          <button className="auth-modal__close" onClick={onClose}>✕</button>
        </div>

        <div className="auth-tabs">
          <button className={`auth-tab${tab === 'signin' ? ' active' : ''}`} onClick={() => { setTab('signin'); setError(''); setMsg('') }}>Sign In</button>
          <button className={`auth-tab${tab === 'signup' ? ' active' : ''}`} onClick={() => { setTab('signup'); setError(''); setMsg('') }}>Sign Up</button>
        </div>

        <form className="auth-form" onSubmit={handleSubmit}>
          <div className="auth-field">
            <label className="auth-label">Email</label>
            <input
              className="auth-input"
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={e => setEmail(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="auth-field">
            <label className="auth-label">Password</label>
            <input
              className="auth-input"
              type="password"
              placeholder={tab === 'signup' ? 'Min 6 characters' : 'Your password'}
              value={pass}
              onChange={e => setPass(e.target.value)}
              required
              minLength={6}
            />
          </div>

          {error && <div className="auth-error">{error}</div>}
          {msg   && <div className="auth-success">{msg}</div>}

          <button className="auth-submit" type="submit" disabled={busy}>
            {busy ? 'Please wait…' : tab === 'signin' ? 'Sign In' : 'Create Account'}
          </button>
        </form>

        <p className="auth-note">
          {tab === 'signin'
            ? <>No account? <button className="auth-link" onClick={() => setTab('signup')}>Sign up free</button></>
            : <>Already have one? <button className="auth-link" onClick={() => setTab('signin')}>Sign in</button></>
          }
        </p>
      </div>
    </div>
  )
}
