import { createHash } from 'node:crypto'
import { Router } from 'express'
import type { Response } from 'express'
import { fileTypeFromBuffer } from 'file-type'
import multer from 'multer'
import { z } from 'zod'
import { extractInvoice, getErrorStatus } from '../services/invoiceExtractor.js'
import { findDuplicateDocument, storeInvoice, storeReceipt } from '../services/invoiceRecords.js'
import type { WorkFile } from '../services/invoiceRecords.js'
import { InvoiceWorkflowError } from '../services/invoiceWorkflow.js'
import { runInvoiceSync } from '../services/sheetSyncWorker.js'

const router = Router()
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 3, parts: 4 },
}).single('files')
const document = z.object({
  kind: z.enum(['invoice', 'receipt', 'auto']).default('invoice'),
  invoiceId: z.string().regex(/^[1-9]\d{0,17}$/).optional(),
  paidBy: z.enum(['Rajan', 'Mohan', 'Rajkumar']).optional(),
})
const allowed = new Set(['application/pdf', 'image/jpeg', 'image/png'])

export function sendWorkflowError(res: Response, error: unknown) {
  if (error instanceof InvoiceWorkflowError) {
    res.status(error.status).json({ error: error.message })
  } else {
    console.error('Invoice request failed:', error instanceof Error ? error.name : 'Unknown error')
    res.status(500).json({ error: 'The invoice app could not save this change. Try again.' })
  }
}

export const acceptDocument: import('express').RequestHandler = (req, res, next) => {
  upload(req, res, (error: unknown) => {
    if (!error) {
      next()
      return
    }
    const message = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
      ? 'The document is larger than 10 MB.'
      : 'Choose one PDF, JPG, or PNG to upload.'
    res.status(400).json({ error: message })
  })
}

export async function readUploadedDocument(uploaded: Express.Multer.File): Promise<WorkFile> {
  return makeWorkFile(uploaded.originalname, uploaded.buffer)
}

export async function makeWorkFile(originalname: string, buffer: Buffer): Promise<WorkFile> {
  const detected = await fileTypeFromBuffer(buffer).catch(() => undefined)
  if (!detected || !allowed.has(detected.mime)) {
    throw new InvoiceWorkflowError('Choose a valid PDF, JPG, or PNG.', 415)
  }
  return {
    filename: originalname, mimeType: detected.mime, buffer,
    hash: createHash('sha256').update(buffer).digest('hex'),
  }
}

router.post('/', acceptDocument, async (req, res) => {
  const input = document.safeParse(req.body)
  const actor = req.session.user?.email
  const uploaded = req.file
  if (!input.success || !uploaded || !actor) {
    res.status(400).json({ error: 'Choose an invoice or a payment proof to upload.' })
    return
  }
  const { kind, invoiceId, paidBy } = input.data
  try {
    const file = await readUploadedDocument(uploaded)
    const existing = await findDuplicateDocument(file.hash, kind, invoiceId)
    if (existing) {
      void runInvoiceSync()
      res.json(existing)
      return
    }

    const extraction = await extractInvoice(file.buffer, file.mimeType).catch((error: unknown) => {
      const status = getErrorStatus(error)
      const message = error instanceof Error ? error.message : ''
      const advice = new Map<number, string>([
        [401, 'The AI provider rejected the API key. Check the key configured for this preview.'],
        [402, 'The AI provider reports insufficient credits. Check the OpenRouter balance and key spending limit.'],
        [403, 'The AI provider denied this request. Check the key permissions and model access.'],
        [404, 'OpenRouter could not route this request. Check that the model has a provider that supports this file type and the app privacy settings.'],
        [429, 'The AI provider is rate limiting requests. Wait briefly and try again.'],
      ])
      console.warn('Invoice extraction failed', {
        providerStatus: status ?? null,
        reason: message === 'AI extraction is not configured' ? 'missing configuration' : 'provider or parsing error',
      })
      throw new InvoiceWorkflowError(
        message === 'AI extraction is not configured'
          ? 'AI extraction is unavailable. Set the OpenRouter API key and restart the backend.'
          : advice.get(status ?? 0) ?? 'The AI provider could not read this document. Try again or record the expense manually.',
        502,
      )
    })
    const detected = kind === 'auto' ? extraction.document_type : kind
    if (detected !== 'invoice' && detected !== 'receipt') throw new InvoiceWorkflowError('Choose Record expense if this is a purchase the app could not identify.')
    const result = detected === 'invoice'
      ? await storeInvoice(file, extraction)
      : await storeReceipt(file, extraction, actor, invoiceId, paidBy)
    void runInvoiceSync()
    res.status(result.kind === 'duplicate' ? 200 : result.kind === 'review' ? 202 : 201).json(result)
  } catch (error) {
    sendWorkflowError(res, error)
  }
})

export default router
