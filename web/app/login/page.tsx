'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Logo } from '@/components/shell'
import { Failure } from '@/components/ui'
import { call } from '@/lib/api'
import type { User } from '@/lib/types'

export default function Page() {
  const router = useRouter()
  const next = useSearchParams().get('next')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    setBusy(true)
    setError('')
    try {
      await call<User>('POST', 'login', { user: f.get('user'), password: f.get('password') })
      router.replace(next && /^\/[a-z]/.test(next) ? next : '/') // only paths of this site
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  return (
    <main className="login">
      <div className="login-art" aria-hidden="true"><i /><i /><i /><i /><i /><i /></div>
      <form className="form" onSubmit={submit}>
        <Logo size={36} />
        <h1>Sign in to TraceFlow</h1>
        {error && <Failure message={error} />}
        <label className="field"><span>User</span><input name="user" autoComplete="username" required autoFocus /></label>
        <label className="field"><span>Password</span><input name="password" type="password" autoComplete="current-password" required /></label>
        <button className="btn primary" disabled={busy}>{busy ? 'Signing in' : 'Sign in'}</button>
        <p className="hint">The server prints the password of the user admin when it starts for the first time.</p>
      </form>
    </main>
  )
}
