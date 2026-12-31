'use client'

import { Bookmark } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { useStored } from '@/lib/store'
import { Dialog, useSay } from './ui'

/** Filters of a page, kept under a name in this browser. */
export function Views({ page, query }: { page: string; query: string }) {
  const [views, setViews] = useStored('views')
  const [ask, setAsk] = useState(false)
  const router = useRouter()
  const say = useSay()
  const mine = views.filter((v) => v.page === page)
  const at = mine.find((v) => v.query === query)
  return (
    <>
      {mine.length > 0 && <select aria-label="Saved views" value={at?.name ?? ''} onChange={(e) => { const v = mine.find((x) => x.name === e.target.value); if (v) router.replace(`${page}${v.query}`, { scroll: false }) }}><option value="" disabled>Saved views</option>{mine.map((v) => <option key={v.name}>{v.name}</option>)}</select>}
      {at ? <button className="btn quiet" onClick={() => { const old = views; setViews(views.filter((v) => v !== at)); say(`Forgot “${at.name}”.`, () => setViews(old)) }}>Forget view</button>
        : query && <button className="btn quiet" onClick={() => setAsk(true)}><Bookmark size={16} aria-hidden="true" />Save view</button>}
      {ask && <Dialog title="Save these filters" className="small" onClose={() => setAsk(false)}><form className="form" onSubmit={(e) => { e.preventDefault(); const name = String(new FormData(e.currentTarget).get('name')).trim(); setViews([...views.filter((v) => v.page !== page || v.name !== name), { name, page, query }]); setAsk(false); say('Saved in this browser.') }}><label className="field"><span>Name</span><input name="name" required maxLength={60} autoFocus /></label><div className="row end"><button className="btn primary">Save</button></div></form></Dialog>}
    </>
  )
}
