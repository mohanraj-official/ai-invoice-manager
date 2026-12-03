import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import './App.css'

type Invoice = {
  id: string
  invoiceId: string
  invoiceNumber: string | null
  invoiceDate: string | null
  dueDate: string | null
  vendor: string | null
  currency: string | null
  total: string | null
  invoiceUrl: string | null
  description: string | null
  category: string | null
  amountPaid: string
  balanceDue: string | null
  overpayment: string | null
  paymentDate: string | null
  paymentStatus: 'unpaid' | 'partially_paid' | 'paid' | 'overpaid'
  syncPending: boolean
}

type Payment = {
  id: string
  date: string
  amount: string
  currency: string
  paidBy: string | null
  reference: string | null
  receipts: { url: string }[]
}

type ReceiptReview = {
  id: string
  filename: string
  targetInvoiceId: string | null
  proof: {
    vendorName: string | null
    invoiceReference: string | null
    transactionReference: string | null
    amount: string
    currency: string
    paymentDate: string
    successful: boolean
  }
}

type Dashboard = {
  invoices: Invoice[]
  reviews: ReceiptReview[]
  canExportExpenses?: boolean
  googleConnected: boolean
  canConnectGoogle: boolean
  billingEmail?: { state: 'disabled' | 'connect' | 'ready' | 'checking' | 'setup' | 'error'; failed: number }
}

type Expense = {
  id: string
  expenseId: string
  description: string
  vendor: string | null
  paymentDate: string
  amount: string
  currency: string
  status: string
  hasReceipt: boolean
  receiptUrl: string | null
  paidBy?: string | null
  linkedInvoice: string | null
  syncPending: boolean
}

type ExpenseDraft = {
  description: string
  vendor: string
  paymentDate: string
  currency: string
  amount: string
  paidBy?: string
  method?: string
  transactionReference?: string
  receiptNumber?: string
}

type UploadResult = {
  kind: 'invoice' | 'receipt' | 'duplicate' | 'review'
  invoiceId: string | null
  reviewId?: string
}

const payers = ['Rajan', 'Mohan', 'Rajkumar']

function PayerOptions() {
  return <><option value="">Select payer</option>{payers.map((name) => <option key={name}>{name}</option>)}</>
}

const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]
const labels = {
  unpaid: 'Unpaid',
  partially_paid: 'Partially paid',
  paid: 'Paid',
  overpaid: 'Paid · Overpaid',
}
const fileTypes = 'application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png'
const pageSize = 5

function formatMoney(amount: string | null, currency: string | null) {
  if (amount === null || !currency) return '—'
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(Number(amount))
}

function formatDate(value: string | null) {
  if (!value) return '—'
  const date = new Date(value + 'T00:00:00Z')
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  }).format(date)
}

function totalByCurrency(invoices: Pick<Invoice, 'currency' | 'total'>[]) {
  const amounts = new Map<string, bigint>()
  for (const { currency, total } of invoices) {
    if (!currency || total === null) continue
    const [units, cents = ''] = total.replace(/^-/, '').split('.')
    const unsigned = BigInt(units) * 100n + BigInt(cents.padEnd(2, '0'))
    const amount = total.startsWith('-') ? -unsigned : unsigned
    amounts.set(currency, (amounts.get(currency) ?? 0n) + amount)
  }
  return [...amounts].sort(([left], [right]) => left.localeCompare(right)).map(([currency, cents]) => {
    const absolute = cents < 0n ? -cents : cents
    const decimal = String(absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0')
    return { currency, amount: cents < 0n ? '-' + decimal : decimal }
  })
}

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'include', ...options })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(result.error || (response.status === 401 ? 'Sign in again to continue.' : 'Try again. The request could not be completed.'))
  }
  return result as T
}

function Chevron({ expanded }: { expanded: boolean }) {
  return <span className={'chevron' + (expanded ? ' chevron-up' : '')} aria-hidden="true" />
}

function Modal({ title, busy, onClose, children }: {
  title: string; busy: boolean; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog ref={ref} className="invoice-dialog" aria-label={title} onCancel={(event) => {
      event.preventDefault()
      if (!busy) onClose()
    }}>
      <div className="dialog-heading">
        <h2>{title}</h2>
        <button className="icon-button" type="button" aria-label="Close" disabled={busy} onClick={onClose}>×</button>
      </div>
      {children}
    </dialog>
  )
}

function InvoiceDetails({ invoice, onReceipt }: { invoice: Invoice; onReceipt: () => void }) {
  const [activity, setActivity] = useState<{ payments: Payment[]; error: string }>()
  const [savingPayer, setSavingPayer] = useState(false)
  const [payerError, setPayerError] = useState('')
  const { id, amountPaid, syncPending } = invoice

  async function updatePayer(paymentId: string, paidBy: string) {
    setPayerError('')
    setSavingPayer(true)
    try {
      const saved = await api<{ paidBy: string | null }>('/api/invoices/' + id + '/payments/' + paymentId + '/payer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paidBy }),
      })
      setActivity((current) => current && { ...current, payments: current.payments.map((payment) =>
        payment.id === paymentId ? { ...payment, paidBy: saved.paidBy } : payment) })
    } catch (error) {
      setPayerError(error instanceof Error ? error.message : 'Could not save payer.')
    } finally {
      setSavingPayer(false)
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    void api<{ payments: Payment[] }>('/api/invoices/' + id, { signal: controller.signal })
      .then(({ payments }) => setActivity({ payments, error: '' }))
      .catch((error: Error) => { if (!controller.signal.aborted) setActivity({ payments: [], error: error.message }) })
    return () => controller.abort()
  }, [id, amountPaid, syncPending])

  return (
    <div className="invoice-details" id={'details-' + id}>
      {invoice.description && <p className="detail-description">{invoice.description}</p>}
      <dl className="invoice-facts">
        <div><dt>Invoice date</dt><dd>{formatDate(invoice.invoiceDate)}</dd></div>
        <div><dt>Due date</dt><dd>{formatDate(invoice.dueDate)}</dd></div>
        <div><dt>Amount paid</dt><dd>{formatMoney(invoice.amountPaid, invoice.currency)}</dd></div>
        <div><dt>Balance due</dt><dd>{formatMoney(invoice.balanceDue, invoice.currency)}</dd></div>
        {Number(invoice.overpayment) > 0 && <div><dt>Overpayment</dt><dd>{formatMoney(invoice.overpayment, invoice.currency)}</dd></div>}
      </dl>
      {activity?.error && <p className="inline-error" role="alert">{activity.error}</p>}
      {payerError && <p className="inline-error" role="alert">{payerError}</p>}
      {!!activity?.payments.length && (
        <ul className="payment-entries" aria-label="Verified payments">
          {activity.payments.map((payment) => (
            <li key={payment.id}>
              <span><strong>{formatMoney(payment.amount, payment.currency)}</strong> · {formatDate(payment.date)}
                {payment.paidBy && ' · ' + payment.paidBy}</span>
              <label>Paid by{' '}
                <select value={payment.paidBy ?? ''} disabled={savingPayer} onChange={(event) => void updatePayer(payment.id, event.target.value)}>
                  <PayerOptions />
                </select>
              </label>
              <div className="proof-links">
                {payment.receipts.map((receipt, index) => <a key={receipt.url} href={receipt.url} target="_blank" rel="noreferrer">
                  {payment.receipts.length === 1 ? 'Payment proof' : 'Proof ' + (index + 1)}
                </a>)}
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="detail-actions">
        {invoice.invoiceUrl && <a className="button button-outline" href={invoice.invoiceUrl} target="_blank" rel="noreferrer">Open invoice ↗</a>}
        <button className="button button-primary" type="button" onClick={onReceipt}>Upload receipt</button>
      </div>
    </div>
  )
}

function ExpenseForm({ expense, initialFile, onClose, onSave }: {
  expense?: Expense
  initialFile?: File
  onClose: () => void
  onSave: (expense: Expense) => void
}) {
  const [mode, setMode] = useState<'receipt' | 'manual'>(expense || initialFile ? 'receipt' : 'manual')
  const [file, setFile] = useState(initialFile)
  const [receiptRead, setReceiptRead] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const [draft, setDraft] = useState<ExpenseDraft>(() => ({
    paidBy: expense?.paidBy ?? '',
    description: expense?.description ?? '',
    vendor: expense?.vendor ?? '',
    amount: expense?.amount ?? '',
    currency: expense?.currency ?? 'INR',
    paymentDate: expense?.paymentDate ?? new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date()),
  }))
  const [busy, setBusy] = useState<'read' | 'save'>()
  const [error, setError] = useState('')
  const reading = mode === 'receipt' && !receiptRead

  async function readReceipt() {
    if (!file) return
    setBusy('read')
    setError('')
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('Choose a file up to 10 MB.')
      const form = new FormData()
      form.set('files', file)
      const proof = await api<ExpenseDraft>('/api/expenses/read-receipt', { method: 'POST', body: form })
      setDraft({
        ...proof,
        paidBy: expense?.paidBy ?? '',
        description: expense?.description ?? proof.description,
        vendor: proof.vendor || expense?.vendor || '',
      })
      setReceiptRead(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not read this receipt.')
    } finally {
      setBusy(undefined)
    }
  }

  async function save() {
    setBusy('save')
    setError('')
    try {
      const form = new FormData()
      if (mode === 'receipt' && file) form.set('files', file)
      form.set('details', JSON.stringify(expense ? draft : { requestId, details: draft }))
      const path = expense ? '/api/expenses/' + expense.id + '/receipt' : '/api/expenses'
      onSave(await api<Expense>(path, { method: 'POST', body: form }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this expense.')
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Modal title={expense ? 'Add expense receipt' : 'Record expense'} busy={Boolean(busy)} onClose={onClose}>
      {expense
        ? <p className="dialog-intro">{expense.expenseId} · {expense.description} · {formatMoney(expense.amount, expense.currency)}</p>
        : <div className="segments expense-modes" aria-label="Expense entry method">
          <button type="button" aria-pressed={mode === 'receipt'} disabled={Boolean(busy)} onClick={() => {
            setError('')
            setMode('receipt')
          }}>Upload receipt</button>
          <button type="button" aria-pressed={mode === 'manual'} disabled={Boolean(busy)} onClick={() => {
            setError('')
            setMode('manual')
            if (receiptRead) {
              setReceiptRead(false)
              setDraft(({ description, vendor, paymentDate, currency, amount }) => ({ description, vendor, paymentDate, currency, amount }))
            }
          }}>Enter manually</button>
        </div>}
      <form className="dialog-form" key={mode} onSubmit={(event) => {
        event.preventDefault()
        if (reading) void readReceipt()
        else void save()
      }}>
        {mode === 'receipt' && <label>Receipt or payment screenshot
          <input type="file" accept={fileTypes} disabled={Boolean(busy)} onChange={(event) => {
            setFile(event.currentTarget.files?.[0])
            setReceiptRead(false)
            setError('')
          }} />
        </label>}
        {mode === 'receipt' && file && <small className="filename">{file.name}</small>}
        {!reading && <>
          {!expense && <label>What did you pay for?
            <input value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              placeholder="e.g. Whiteboard" maxLength={160} required disabled={Boolean(busy)} />
          </label>}
          <div className="expense-fields">
            <label>Amount paid
              <input value={draft.amount} onChange={(event) => setDraft({ ...draft, amount: event.target.value })}
                inputMode="decimal" pattern={'(?:0|[1-9][0-9]{0,12})(?:[.][0-9]{1,2})?'} required disabled={Boolean(busy) || Boolean(expense)} />
            </label>
            <label>Currency
              <input value={draft.currency} onChange={(event) => setDraft({ ...draft, currency: event.target.value.toUpperCase() })}
                maxLength={3} pattern="[A-Z]{3}" required disabled={Boolean(busy) || Boolean(expense)} />
            </label>
          </div>
          <label>Payment date
            <input type="date" value={draft.paymentDate} onChange={(event) => setDraft({ ...draft, paymentDate: event.target.value })}
              required disabled={Boolean(busy) || Boolean(expense)} />
          </label>
          <label>Vendor <span className="optional">(optional)</span>
            <input value={draft.vendor} onChange={(event) => setDraft({ ...draft, vendor: event.target.value })}
              maxLength={160} disabled={Boolean(busy)} />
          </label>
          <label>Paid by <span className="optional">(optional)</span>
            <select value={draft.paidBy ?? ''} disabled={Boolean(busy)} onChange={(event) => setDraft({ ...draft, paidBy: event.target.value })}>
              <PayerOptions />
            </select>
          </label>
          {mode === 'receipt' && draft.receiptNumber && <small>Receipt {draft.receiptNumber}</small>}
        </>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit" disabled={Boolean(busy) || (mode === 'receipt' && !file)}>
          {busy === 'read' ? 'Reading receipt…' : busy === 'save' ? 'Saving…'
            : reading ? 'Read receipt' : expense ? 'Save receipt' : 'Save paid expense'}
        </button>
      </form>
    </Modal>
  )
}

function LinkExpense({ expense, invoices, onClose, onSave }: {
  expense: Expense
  invoices: Invoice[]
  onClose: () => void
  onSave: (expense: Expense) => void
}) {
  const [invoiceId, setInvoiceId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function link() {
    setBusy(true)
    setError('')
    try {
      onSave(await api<Expense>('/api/expenses/' + expense.id + '/link-invoice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceId }),
      }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not link this expense.')
    } finally {
      setBusy(false)
    }
  }

  return <Modal title="Link expense to invoice" busy={busy} onClose={onClose}>
    <p className="dialog-intro">{formatMoney(expense.amount, expense.currency)} paid on {formatDate(expense.paymentDate)} for {expense.description}.</p>
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); void link() }}>
      <label>Invoice
        <select value={invoiceId} disabled={busy} onChange={(event) => setInvoiceId(event.target.value)} required>
          <option value="">Select invoice</option>
          {invoices.filter((invoice) => invoice.currency === expense.currency && invoice.total).map((invoice) =>
            <option key={invoice.id} value={invoice.id}>{[invoice.invoiceId, invoice.vendor, invoice.invoiceNumber,
              formatMoney(invoice.total, invoice.currency)].filter(Boolean).join(' · ')}</option>,
          )}
        </select>
      </label>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <button className="button button-primary" type="submit" disabled={busy || !invoiceId}>{busy ? 'Linking…' : 'Confirm payment link'}</button>
    </form>
  </Modal>
}

export default function App({ user, onLogout }: { user: { name: string }; onLogout: () => void }) {
  const [dashboard, setDashboard] = useState<Dashboard>()
  const [expenses, setExpenses] = useState<Expense[]>([])
  const [expenseLoadError, setExpenseLoadError] = useState('')
  const [expenseForm, setExpenseForm] = useState<{ expense?: Expense; file?: File }>()
  const [expenseLink, setExpenseLink] = useState<Expense>()
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [uploadError, setUploadError] = useState('')
  const [search, setSearch] = useState('')
  const [vendor, setVendor] = useState('')
  const [month, setMonth] = useState('')
  const [year, setYear] = useState('')
  const [awaiting, setAwaiting] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [expandedId, setExpandedId] = useState<string>()
  const [busy, setBusy] = useState<'invoice' | 'receipt' | 'review'>()
  const [receipt, setReceipt] = useState<{ invoice: Invoice; file?: File }>()
  const [exportUrl, setExportUrl] = useState('')
  const [uploadResults, setUploadResults] = useState<{ name: string; status: string }[]>([])
  const [payer, setPayer] = useState('')
  const [review, setReview] = useState<{ id: string; invoiceId: string }>()
  const [modalError, setModalError] = useState('')
  const [dragged, setDragged] = useState<'invoice' | 'receipt'>()
  const invoicePicker = useRef<HTMLInputElement>(null)
  const requestId = useRef(0)

  const load = useCallback(async (signal?: AbortSignal) => {
    const id = ++requestId.current
    const [invoiceResult, expenseResult] = await Promise.allSettled([
      api<Dashboard>('/api/invoices', { signal }),
      api<{ expenses: Expense[] }>('/api/expenses', { signal }),
    ])
    if (id !== requestId.current || signal?.aborted) return
    if (invoiceResult.status === 'fulfilled') {
      setDashboard(invoiceResult.value)
      setLoadError('')
    } else {
      setLoadError(invoiceResult.reason instanceof Error ? invoiceResult.reason.message : 'Could not load invoices.')
    }
    if (expenseResult.status === 'fulfilled') {
      setExpenses(expenseResult.value.expenses)
      setExpenseLoadError('')
    } else {
      setExpenseLoadError('Could not load expenses.')
    }
  }, [])
  const syncing = dashboard?.invoices.some((invoice) => invoice.syncPending) || expenses.some((expense) => expense.syncPending)
  useEffect(() => {
    const controller = new AbortController()
    queueMicrotask(() => { if (!controller.signal.aborted) void load(controller.signal) })
    const refreshWhenFocused = () => { void load(controller.signal) }
    window.addEventListener('focus', refreshWhenFocused)
    return () => {
      controller.abort()
      window.removeEventListener('focus', refreshWhenFocused)
    }
  }, [load])
  const checkingMail = dashboard?.billingEmail?.state === 'checking'
  const mailEnabled = Boolean(dashboard?.billingEmail && dashboard.billingEmail.state !== 'disabled')
  useEffect(() => {
    if (!syncing && !mailEnabled) return
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, syncing || checkingMail ? 4000 : 60000)
    return () => window.clearInterval(timer)
  }, [load, syncing, checkingMail, mailEnabled])

  const invoices = dashboard?.invoices ?? []
  const vendorOptions = [...new Set([...invoices, ...expenses].flatMap((row) => row.vendor ? [row.vendor] : []))].sort((a, b) => a.localeCompare(b))
  const yearOptions = [...new Set([
    ...invoices.flatMap((invoice) => invoice.invoiceDate ? [invoice.invoiceDate.slice(0, 4)] : []),
    ...expenses.map((expense) => expense.paymentDate.slice(0, 4)),
  ])].sort().reverse()
  const visibleExpenses = expenses.filter((expense) =>
    (!month || expense.paymentDate.slice(5, 7) === month) && (!year || expense.paymentDate.slice(0, 4) === year),
  )
  const query = search.trim().toLowerCase()
  const matches = invoices.filter((invoice) =>
    (!query || [invoice.vendor, invoice.invoiceId, invoice.invoiceNumber].some((value) => value?.toLowerCase().includes(query))) &&
    (!vendor || invoice.vendor === vendor) && (!month || invoice.invoiceDate?.slice(5, 7) === month) &&
    (!year || invoice.invoiceDate?.slice(0, 4) === year) &&
    (!awaiting || invoice.paymentStatus === 'unpaid' || invoice.paymentStatus === 'partially_paid'),
  )
  const entries = [
    ...matches.map((invoice) => ({ date: invoice.invoiceDate ?? '', invoice } as const)),
    ...visibleExpenses.filter((expense) => !awaiting && !expense.linkedInvoice &&
      (!vendor || expense.vendor === vendor) && (!query || [expense.description, expense.vendor, expense.expenseId].some((value) => value?.toLowerCase().includes(query))))
      .map((expense) => ({ date: expense.paymentDate, expense } as const)),
  ].sort((a, b) => b.date.localeCompare(a.date))
  const visible = showAll ? entries : entries.slice(0, pageSize)
  const totals = totalByCurrency(entries.map((entry) => 'invoice' in entry ? entry.invoice : { currency: entry.expense.currency, total: entry.expense.amount }))
  const narrowed = Boolean(query || vendor || month || year || awaiting)
  const pendingReview = dashboard?.reviews.find((row) => row.id === review?.id)
  const reviewInvoice = invoices.find((invoice) => invoice.id === review?.invoiceId)
  const comparedBalance = reviewInvoice?.balanceDue
  const reviewedAmount = pendingReview?.proof.amount
  const reviewNote = !reviewInvoice ? 'Choose the invoice that matches this proof.' :
    comparedBalance == null || reviewedAmount == null ? 'Check the amount on the original invoice.' :
    Number(reviewedAmount) > Number(comparedBalance) ? 'The proof exceeds the outstanding amount. Check for an existing payment or choose another invoice.' :
    Number(reviewedAmount) < Number(comparedBalance) ? 'This proof covers part of the outstanding amount.' :
    'The amounts agree. Check the vendor and invoice reference before confirming.'

  function openReceipt(invoice: Invoice) {
    setModalError('')
    setPayer('')
    setReceipt({ invoice })
  }

  function handleExpenseSave(saved: Expense) {
    if (expenseForm && !expenseForm.expense) {
      setMonth('')
      setYear('')
    }
    setExpenseForm(undefined)
    setExpenseLink(undefined)
    setNotice(saved.expenseId + (saved.linkedInvoice ? ' linked to ' + saved.linkedInvoice + '.' : ' saved.'))
    setUploadError('')
    void load()
  }

  function resetListView() {
    setShowAll(false)
    setExpandedId(undefined)
  }

  function handleResult(result: UploadResult) {
    setNotice({
      invoice: 'Invoice added as unpaid.',
      receipt: 'Receipt matched. The invoice will update when its proof is saved.',
      duplicate: 'Already recorded. The existing invoice was kept.',
      review: 'Check which invoice this receipt belongs to.',
    }[result.kind])
    if (result.reviewId) setReview({ id: result.reviewId, invoiceId: result.invoiceId ?? '' })
    if (result.kind === 'invoice') {
      setSearch('')
      setVendor('')
      setMonth('')
      setYear('')
      setAwaiting(false)
      resetListView()
    }
  }

  async function uploadFile(kind: 'invoice' | 'receipt', file: File, invoiceId?: string) {
    setBusy(kind)
    setNotice('')
    setUploadError('')
    setModalError('')
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('Choose a file smaller than 10 MB.')
      const form = new FormData()
      form.set('kind', kind)
      if (invoiceId) form.set('invoiceId', invoiceId)
      if (kind === 'receipt' && payer.trim()) form.set('paidBy', payer.trim())
      form.set('files', file)
      const result = await api<UploadResult>('/api/upload', { method: 'POST', body: form })
      if (kind === 'receipt') setReceipt(undefined)
      await load()
      handleResult(result)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The upload did not finish.'
      if (kind === 'invoice') setUploadError(message)
      else setModalError(message)
    } finally {
      setBusy(undefined)
    }
  }

  async function uploadBatch(files: File[]) {
    if (!files.length || busy) return
    setBusy('invoice')
    setNotice('')
    setUploadError('')
    setUploadResults(files.map((file) => ({ name: file.name, status: 'Queued' })))
    try {
      for (const [index, file] of files.entries()) {
        let status: string
        try {
          if (file.size > 10 * 1024 * 1024) throw new Error('File exceeds 10 MB.')
          const form = new FormData()
          form.set('kind', 'auto')
          form.set('files', file)
          const result = await api<UploadResult>('/api/upload', { method: 'POST', body: form })
          status = { invoice: 'Bill added', receipt: 'Payment matched', review: 'Needs review', duplicate: 'Already added' }[result.kind]
        } catch (error) {
          status = error instanceof Error ? error.message : 'Upload failed.'
        }
        setUploadResults((results) => results.map((result, position) => position === index ? { ...result, status } : result))
      }
      await load()
    } finally {
      setBusy(undefined)
    }
  }

  async function exportExpenses() {
    setUploadError('')
    setNotice('')
    setBusy('invoice')
    try {
      const result = await api<{ url: string | null }>('/api/expenses/export', { method: 'POST' })
      setNotice('Expenses exported to Google Sheets.')
      setExportUrl(result.url ?? '')
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Export failed.')
    } finally {
      setBusy(undefined)
    }
  }

  async function recordReviewedExpense(row: ReceiptReview) {
    setBusy('review')
    setModalError('')
    try {
      const response = await fetch('/api/receipt-reviews/' + row.id + '/file', { credentials: 'same-origin' })
      if (!response.ok) throw new Error('Could not open this proof.')
      const blob = await response.blob()
      setExpenseForm({ file: new File([blob], row.filename, { type: blob.type }) })
      setReview(undefined)
    } catch (error) {
      setModalError(error instanceof Error ? error.message : 'Could not open this proof.')
    } finally {
      setBusy(undefined)
    }
  }

  async function applyReview() {
    if (!review?.invoiceId) return
    setBusy('review')
    setModalError('')
    try {
      const result = await api<UploadResult>('/api/receipt-reviews/' + review.id + '/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceId: review.invoiceId }),
      })
      setReview(undefined)
      handleResult(result)
      await load()
    } catch (error) {
      setModalError(error instanceof Error ? error.message : 'Could not confirm the receipt.')
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <span className="brand"><span className="brand-mark" aria-hidden="true">C</span>ChatDeal</span>
          <div className="account"><span>{user.name}</span><button type="button" className="quiet-link" onClick={onLogout}>Sign out</button></div>
        </div>
      </header>
      <main className="workspace">
        <div className="page-title">
          <h1>Expense Tracker</h1>
          <p>Track invoices, payment proof, and expenses.</p>
        </div>

        <input ref={invoicePicker} type="file" accept={fileTypes} multiple hidden onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          void uploadBatch(files)
        }} />
        <div className="upload-grid">
          <button type="button" disabled={Boolean(busy)} className={'upload-action upload-invoice' + (dragged ? ' dragging' : '')}
            onClick={() => invoicePicker.current?.click()}
            onDragOver={(event) => { event.preventDefault(); if (!busy) setDragged('invoice') }}
            onDragLeave={() => setDragged(undefined)}
            onDrop={(event) => { event.preventDefault(); setDragged(undefined); void uploadBatch(Array.from(event.dataTransfer.files)) }}>
            <span className="upload-icon" aria-hidden="true">↑</span>
            <span><strong>{busy === 'invoice' ? 'Working…' : 'Upload files'}</strong><small>Drop or browse bills, receipts, and payment proof</small></span>
          </button>
          <button type="button" disabled={Boolean(busy)} className="upload-action upload-receipt" onClick={() => setExpenseForm({})}>
            <span className="upload-icon" aria-hidden="true">+</span>
            <span><strong>Record expense</strong><small>Add a purchase manually</small></span>
          </button>
        </div>
        <p className="file-note">PDF, JPG, or PNG · Up to 10 MB per file</p>
        {!!uploadResults.length && <ul className="feedback batch-results" aria-label="Upload results" aria-live="polite">
          {uploadResults.map(({ name, status }, index) => <li key={index}><strong>{name}</strong> · {status}</li>)}
        </ul>}
        {dashboard?.canExportExpenses && <button type="button" className="button button-outline" disabled={Boolean(busy)}
          onClick={() => void exportExpenses()}>Export to Google Sheets</button>}
        {exportUrl && <> <a href={exportUrl} target="_blank" rel="noreferrer">Open Google Sheet</a></>}
        {notice && <p className="feedback" role="status">{notice}</p>}
        {uploadError && <p className="feedback feedback-error" role="alert">{uploadError}</p>}
        {dashboard && !dashboard.googleConnected && <p className="feedback">
          Drive and Sheets will sync once Google is connected.
          {dashboard.canConnectGoogle && <> <a href="/api/auth/google/login" target="_blank" rel="noreferrer">Connect Google</a></>}
        </p>}

        {dashboard?.billingEmail && dashboard.billingEmail.state !== 'disabled' && <p className="feedback">
          {dashboard.billingEmail.state === 'connect' ? <>
            Connect business Gmail to import Google Workspace and Claude bills.{' '}
            {dashboard.canConnectGoogle && <a href="/api/auth/google/login" target="_blank" rel="noreferrer">Connect Gmail</a>}
          </> : dashboard.billingEmail.state === 'checking' ? 'Checking Gmail for Google Workspace and Claude bills…'
            : dashboard.billingEmail.state === 'ready' ? 'Gmail import is on for Google Workspace and Claude.'
            : dashboard.billingEmail.state === 'setup' ? 'Gmail import is waiting for database setup.'
            : 'Gmail import is temporarily unavailable and will retry.'}
          {dashboard.billingEmail.failed > 0 && ` ${dashboard.billingEmail.failed} attachment(s) could not be added yet.`}
        </p>}

        {!!dashboard?.reviews.length && (
          <section className="review-list" aria-label="Receipts to review">
            {dashboard.reviews.map((row) => (
              <button type="button" className="review-notice" key={row.id} disabled={Boolean(busy)} onClick={() => {
                setModalError('')
                setReview({ id: row.id, invoiceId: row.targetInvoiceId ?? '' })
              }}>
                <span><strong>Receipt needs review</strong><small>{row.proof.vendorName ?? row.filename} · {formatMoney(row.proof.amount, row.proof.currency)}</small></span>
                <span>Review ↗</span>
              </button>
            ))}
          </section>
        )}

        <section className="register" aria-labelledby="register-title">
          <div className="register-heading">
            <h2 id="register-title">Expenses</h2>
            <div className="segments" aria-label="Expense list">
              <button type="button" aria-pressed={!awaiting} onClick={() => { setAwaiting(false); resetListView() }}>All expenses</button>
              <button type="button" aria-pressed={awaiting} onClick={() => { setAwaiting(true); resetListView() }}>Awaiting payment proof</button>
            </div>
          </div>

          <div className="filters">
            <input type="search" value={search} onChange={(event) => { setSearch(event.target.value); resetListView() }}
              aria-label="Search expenses" placeholder="Search vendor, expense, or invoice number" />
            <select aria-label="Vendor" value={vendor} onChange={(event) => { setVendor(event.target.value); resetListView() }}>
              <option value="">All vendors</option>
              {vendorOptions.map((item) => <option key={item}>{item}</option>)}
            </select>
            <select aria-label="Month" value={month} onChange={(event) => { setMonth(event.target.value); resetListView() }}>
              <option value="">All months</option>
              {months.map((label, index) => <option key={label} value={String(index + 1).padStart(2, '0')}>{label}</option>)}
            </select>
            <select aria-label="Year" value={year} onChange={(event) => { setYear(event.target.value); resetListView() }}>
              <option value="">All years</option>
              {yearOptions.map((item) => <option key={item}>{item}</option>)}
            </select>
          </div>

          {dashboard && <div className="invoice-totals">
            <div><span>{narrowed ? 'Matching expenses' : 'Total expenses'}</span><strong>{entries.length}</strong></div>
            <div><span>Expense amount</span><strong>
              {totals.length ? totals.map(({ currency, amount }) => formatMoney(amount, currency)).join(' · ') : '—'}
            </strong></div>
          </div>}
          {loadError && <p className="feedback feedback-error" role="alert">{loadError} <button className="quiet-link" type="button" onClick={() => void load()}>Retry</button></p>}
          {!dashboard && !loadError && <p className="empty-state" role="status">Loading expenses…</p>}
          {dashboard && !visible.length && <p className="empty-state">
            {narrowed ? 'No expenses match this view.' : 'Upload a file to start tracking expenses.'}
          </p>}

          <ul className="invoice-list">
            {visible.map((entry) => {
              if ('expense' in entry) {
                const { expense } = entry
                return (
                  <li className="invoice-item" key={'expense-' + expense.id}>
                    <details className="expense-detail">
                      <summary className="invoice-row">
                        <span className="invoice-identity">
                          <strong>{expense.description}</strong>
                          <small>{[expense.expenseId, expense.vendor, expense.paidBy, formatDate(expense.paymentDate)].filter(Boolean).join(' · ')}</small>
                        </span>
                        <span className="invoice-amount">{formatMoney(expense.amount, expense.currency)}</span>
                        <span className="invoice-state">
                          <span className={'status ' + (expense.hasReceipt || expense.linkedInvoice ? 'status-paid' : 'status-unpaid')}>
                            {expense.linkedInvoice ?? (expense.hasReceipt ? 'Paid' : 'Paid · No receipt')}
                          </span>
                          {expense.syncPending && <small>Sync pending</small>}
                        </span>
                        <Chevron expanded={false} />
                      </summary>
                      <div className="invoice-details detail-actions">
                        {expense.receiptUrl && <a className="button button-outline" href={expense.receiptUrl} target="_blank" rel="noreferrer">Open receipt ↗</a>}
                        {!expense.hasReceipt && <button className="button button-outline" type="button" onClick={() => setExpenseForm({ expense })}>Add receipt</button>}
                        {!expense.linkedInvoice && <button className="button button-outline" type="button" onClick={() => setExpenseLink(expense)}>Link to invoice</button>}
                        {expense.hasReceipt && !expense.receiptUrl && <small>Receipt sync pending</small>}
                        {expense.linkedInvoice && <small>Linked to {expense.linkedInvoice}</small>}
                      </div>
                    </details>
                  </li>
                )
              }
              const { invoice } = entry
              const expanded = expandedId === invoice.id
              return <li key={invoice.id} className="invoice-item">
                <button className="invoice-row" type="button" aria-expanded={expanded}
                  aria-controls={expanded ? 'details-' + invoice.id : undefined}
                  onClick={() => setExpandedId(expanded ? undefined : invoice.id)}>
                  <span className="invoice-identity">
                    <strong>{invoice.vendor ?? 'Vendor not recorded'}</strong>
                    <small>{[invoice.invoiceId, invoice.invoiceNumber, invoice.invoiceDate && formatDate(invoice.invoiceDate)].filter(Boolean).join(' · ')}</small>
                  </span>
                  <span className="invoice-amount">{formatMoney(invoice.total, invoice.currency)}</span>
                  <span className="invoice-state">
                    <span className={'status status-' + invoice.paymentStatus}>{labels[invoice.paymentStatus]}</span>
                    {invoice.syncPending && <small>Sync pending</small>}
                  </span>
                  <Chevron expanded={expanded} />
                </button>
                {expanded && <InvoiceDetails invoice={invoice} onReceipt={() => openReceipt(invoice)} />}
              </li>
            })}
          </ul>
          {entries.length > pageSize && <button className="show-button" type="button"
            aria-expanded={showAll} onClick={() => {
              if (showAll) setExpandedId(undefined)
              setShowAll(!showAll)
            }}>{showAll ? 'Show less' : 'Show all expenses'} <Chevron expanded={showAll} /></button>}
        </section>
        {expenseLoadError && <p className="feedback feedback-error" role="alert">{expenseLoadError} <button className="quiet-link" type="button" onClick={() => void load()}>Retry</button></p>}
      </main>

      {expenseForm && <ExpenseForm expense={expenseForm.expense} initialFile={expenseForm.file}
        onClose={() => setExpenseForm(undefined)} onSave={handleExpenseSave} />}
      {expenseLink && <LinkExpense expense={expenseLink} invoices={invoices}
        onClose={() => setExpenseLink(undefined)} onSave={handleExpenseSave} />}
      {receipt && <Modal title="Upload receipt" busy={Boolean(busy)} onClose={() => setReceipt(undefined)}>
        <p className="dialog-intro">{[receipt.invoice.invoiceId, receipt.invoice.vendor, receipt.invoice.invoiceNumber].filter(Boolean).join(' · ')}</p>
        <form className="dialog-form" onSubmit={(event) => {
          event.preventDefault()
          if (receipt.file) void uploadFile('receipt', receipt.file, receipt.invoice.id)
        }}>
          <label>Payment proof
            <input type="file" accept={fileTypes} disabled={Boolean(busy)} onChange={(event) => {
              setReceipt({ ...receipt, file: event.target.files?.[0] })
            }} />
          </label>
          {receipt.file && <small className="filename">{receipt.file.name}</small>}
          <label>Paid by <span className="optional">(optional)</span>
            <select value={payer} disabled={Boolean(busy)} onChange={(event) => setPayer(event.target.value)}>
              <PayerOptions />
            </select>
          </label>
          {modalError && <p className="inline-error" role="alert">{modalError}</p>}
          <button className="button button-primary" type="submit" disabled={Boolean(busy) || !receipt.file}>
            {busy ? 'Checking payment proof…' : 'Upload receipt'}
          </button>
        </form>
      </Modal>}
      {review && pendingReview && <Modal title="Match receipt" busy={Boolean(busy)} onClose={() => setReview(undefined)}>
        <p className="dialog-intro">{reviewNote}</p>
        <div className="proof-preview">
          <strong>{pendingReview.proof.vendorName ?? pendingReview.filename}</strong>
          <span>{formatMoney(pendingReview.proof.amount, pendingReview.proof.currency)} · {formatDate(pendingReview.proof.paymentDate)}</span>
          {pendingReview.proof.transactionReference && <span>Payment reference {pendingReview.proof.transactionReference}</span>}
          <a href={'/api/receipt-reviews/' + pendingReview.id + '/file'} target="_blank" rel="noreferrer">Open payment proof ↗</a>
        </div>
        <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); void applyReview() }}>
          <label>Invoice
            <select value={review.invoiceId} disabled={Boolean(busy)} onChange={(event) => setReview({ ...review, invoiceId: event.target.value })}>
              <option value="">Select invoice</option>
              {invoices.filter((invoice) => invoice.currency === pendingReview.proof.currency).map((invoice) =>
                <option key={invoice.id} value={invoice.id}>{[invoice.invoiceId, invoice.vendor, invoice.invoiceNumber,
                  formatMoney(invoice.total, invoice.currency)].filter(Boolean).join(' · ')}</option>,
              )}
            </select>
          </label>
          {reviewInvoice && <div className="proof-preview">
            <strong>{reviewInvoice.vendor ?? reviewInvoice.invoiceId}</strong>
            <span>Outstanding {formatMoney(reviewInvoice.balanceDue, reviewInvoice.currency)}</span>
            {reviewInvoice.invoiceUrl && <a href={reviewInvoice.invoiceUrl} target="_blank" rel="noreferrer">Open selected invoice ↗</a>}
          </div>}
          {modalError && <p className="inline-error" role="alert">{modalError}</p>}
          <button className="button button-primary" type="submit" disabled={Boolean(busy) || !review.invoiceId}>
            {busy ? 'Working…' : 'Confirm match'}
          </button>
          <button className="button button-outline" type="button" disabled={Boolean(busy)}
            onClick={() => void recordReviewedExpense(pendingReview)}>Record as a separate expense</button>
        </form>
      </Modal>}
    </>
  )
}
