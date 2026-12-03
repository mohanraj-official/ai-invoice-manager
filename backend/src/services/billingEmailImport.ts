import { google } from 'googleapis'
import type { gmail_v1 } from 'googleapis'
import pool from '../db/postgres.js'
import { makeWorkFile } from '../routes/postgresUpload.js'
import { googleOAuthClient } from './googleAuth.js'
import { extractInvoice } from './invoiceExtractor.js'
import { findDuplicateDocument, storeInvoice, storeReceipt } from './invoiceRecords.js'
import { InvoiceWorkflowError } from './invoiceWorkflow.js'
import { runInvoiceSync } from './sheetSyncWorker.js'

const maxFilesPerRun = 12
const maxFileBytes = 10 * 1024 * 1024
const intervalMs = 15 * 60 * 1000
const claudeSenders = new Set(['claude.subscription.cd@gmail.com', 'billing@anthropic.com', 'invoice+statements@mail.anthropic.com'])
const workspaceSender = 'payments-noreply@google.com'
const gmailQuery = 'has:attachment filename:pdf {from:payments-noreply@google.com from:claude.subscription.cd@gmail.com from:billing@anthropic.com from:invoice+statements@mail.anthropic.com}'

type State = 'disabled' | 'connect' | 'ready' | 'checking' | 'setup' | 'error'
let state: State = 'connect'
let running: Promise<void> | undefined
export const billingEmailEnabled = () => process.env.GMAIL_BILLING_IMPORT_ENABLED === 'true'
export const billingOwner = () => process.env.ADMIN_USER_EMAIL?.trim().toLowerCase()

function header(payload: gmail_v1.Schema$MessagePart, key: string): string {
  return payload.headers?.find((item) => item.name?.toLowerCase() === key)?.value ?? ''
}

export function billingVendor(payload: gmail_v1.Schema$MessagePart): 'workspace' | 'claude' | undefined {
  const from = header(payload, 'from').trim().toLowerCase()
  const sender = /<([^<>]+)>$/.exec(from)?.[1] ?? from
  const subject = header(payload, 'subject').toLowerCase()
  if (sender === workspaceSender && subject.includes('google workspace') && subject.includes('invoice')) return 'workspace'
  if (claudeSenders.has(sender) && /\b(?:claude|anthropic)\b/.test(subject) &&
      /\b(?:invoice|receipt|renewed|billing)\b/.test(subject)) return 'claude'
}

function attachments(payload: gmail_v1.Schema$MessagePart): gmail_v1.Schema$MessagePart[] {
  const parts = [...(payload.parts ?? []).flatMap(attachments)]
  if (payload.filename?.toLowerCase().endsWith('.pdf') && payload.body) parts.push(payload)
  return parts
}

async function importAttachment(
  gmail: gmail_v1.Gmail, mailbox: string, messageId: string, part: gmail_v1.Schema$MessagePart,
  vendor: 'workspace' | 'claude',
): Promise<boolean> {
  const body = part.body
  const partId = part.partId ?? ''
  const keys = [mailbox, messageId, partId]
  const { rowCount } = await pool.query(`
    INSERT INTO billing_email_imports (mailbox, message_id, part_id, status, available_at)
    VALUES ($1, $2, $3, 'processing', NOW() + INTERVAL '15 minutes')
    ON CONFLICT (mailbox, message_id, part_id) DO UPDATE
      SET status = 'processing', available_at = EXCLUDED.available_at
      WHERE billing_email_imports.status IN ('processing', 'retry')
        AND billing_email_imports.available_at <= NOW()
  `, keys)
  if (!rowCount) return false

  let result: 'imported' | 'review' | 'duplicate' | 'retry' | 'needs_upload' = 'retry'
  try {
    if (!part.filename || !body || (body.size ?? 0) > maxFileBytes) {
      throw new InvoiceWorkflowError('Attachment needs manual upload.')
    }
    const data = body.attachmentId
      ? (await gmail.users.messages.attachments.get({
          userId: 'me', messageId, id: body.attachmentId,
        })).data.data
      : body.data
    if (!data || data.length > Math.ceil(maxFileBytes * 4 / 3) + 4) {
      throw new InvoiceWorkflowError('Attachment needs manual upload.')
    }
    const bytes = Buffer.from(data, 'base64url')
    if (bytes.length > maxFileBytes) throw new InvoiceWorkflowError('Attachment needs manual upload.')
    const file = await makeWorkFile(part.filename, bytes)
    if (file.mimeType !== 'application/pdf') throw new InvoiceWorkflowError('Attachment needs manual upload.')

    // Recognized filename types can skip extraction on a repeated or manually uploaded file.
    const kindHint = vendor === 'workspace' || /^invoice[-_ ]/i.test(part.filename) ? 'invoice'
      : /^receipt[-_ ]/i.test(part.filename) ? 'receipt' : undefined
    const previous = kindHint ? await findDuplicateDocument(file.hash, kindHint) : null
    if (previous) {
      result = previous.kind === 'review' ? 'review' : 'duplicate'
    } else {
      const extraction = await extractInvoice(file.buffer, file.mimeType)
      const saved = extraction.document_type === 'invoice'
        ? await storeInvoice(file, extraction)
        : extraction.document_type === 'receipt'
          ? await storeReceipt(file, extraction, mailbox)
          : undefined
      result = saved?.kind === 'duplicate' ? 'duplicate' : saved?.kind === 'review' ? 'review'
        : saved ? 'imported' : 'needs_upload'
    }
  } catch (error) {
    if (error instanceof InvoiceWorkflowError) result = 'needs_upload'
  }
  await pool.query(`
    UPDATE billing_email_imports SET status = $4, available_at = NOW() + INTERVAL '1 hour'
    WHERE mailbox = $1 AND message_id = $2 AND part_id = $3
  `, [...keys, result])
  return true
}

async function importBillingEmail() {
  const owner = billingOwner()
  if (!owner || !googleOAuthClient.credentials.refresh_token) { state = 'connect'; return }
  const { rows: [schema] } = await pool.query<{ ready: boolean }>(
    "SELECT to_regclass('public.billing_email_imports') IS NOT NULL AS ready",
  )
  if (!schema?.ready) { state = 'setup'; return }
  const gmail = google.gmail({ version: 'v1', auth: googleOAuthClient })
  let profile
  try {
    profile = (await gmail.users.getProfile({ userId: 'me' })).data
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status
    if (status === 401 || status === 403) { state = 'connect'; return }
    throw error
  }
  if (profile.emailAddress?.toLowerCase() !== owner) { state = 'connect'; return }

  state = 'checking'
  let processed = 0
  let pageToken: string | undefined
  do {
    const { data } = await gmail.users.messages.list({
      userId: 'me', q: gmailQuery, maxResults: 50, ...(pageToken ? { pageToken } : {}),
    })
    for (const item of data.messages ?? []) {
      if (!item.id) continue
      const { data: message } = await gmail.users.messages.get({ userId: 'me', id: item.id, format: 'full' })
      const payload = message.payload
      const vendor = payload && billingVendor(payload)
      if (!payload || !vendor) continue
      const files = attachments(payload).sort((a, b) =>
        Number(/^receipt/i.test(a.filename ?? '')) - Number(/^receipt/i.test(b.filename ?? '')),
      )
      for (const part of files) {
        if (await importAttachment(gmail, owner, item.id, part, vendor)) processed++
        if (processed >= maxFilesPerRun) break
      }
      if (processed >= maxFilesPerRun) break
    }
    pageToken = data.nextPageToken ?? undefined
  } while (pageToken && processed < maxFilesPerRun)
  state = 'ready'
  if (processed) void runInvoiceSync()
}

export async function billingEmailStatus() {
  if (!billingEmailEnabled()) return { state: 'disabled' as State, failed: 0 }
  if (state !== 'ready' && state !== 'checking') return { state, failed: 0 }
  const { rows: [result] } = await pool.query<{ failed: number }>(`
    SELECT count(*)::int AS failed FROM billing_email_imports
    WHERE mailbox = $1 AND status IN ('needs_upload', 'retry')
  `, [billingOwner()])
  return { state, failed: result?.failed ?? 0 }
}

export function runBillingEmailImport(): Promise<void> {
  if (!billingEmailEnabled()) return Promise.resolve()
  running ??= importBillingEmail()
    .catch(() => {
      state = 'error'
      console.warn('Billing email import will retry.')
    })
    .finally(() => { running = undefined })
  return running
}

export function startBillingEmailImport(): void {
  if (!billingEmailEnabled()) return
  void runBillingEmailImport()
  setInterval(() => { void runBillingEmailImport() }, intervalMs).unref()
}
