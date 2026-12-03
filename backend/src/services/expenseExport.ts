import type { sheets_v4 } from 'googleapis'
import { google } from 'googleapis'
import { googleOAuthClient } from './googleAuth.js'
import { transaction } from './invoiceRecords.js'
import { InvoiceWorkflowError } from './invoiceWorkflow.js'

export const expenseExportHeaders = [
  'S. No.', 'Date', 'Vendor', 'Amount', 'Currency', 'Paid By', 'Invoice No.',
  'Invoice / Bill / Receipt', 'Payment Proof',
]
const title = 'Expenses'
const metadataKey = 'chatdeal_expenses_export_v1'

type Row = {
  date: string | null
  vendor: string
  amount: string | null
  currency: string | null
  payer: string | null
  number: string | null
  original: string | null
  proofs: string[]
}

const cell = (value: string | null): sheets_v4.Schema$CellData =>
  value ? { userEnteredValue: { stringValue: value } } : {}

function links(urls: string[]): sheets_v4.Schema$CellData {
  const unique = [...new Set(urls)].filter((url) => url.startsWith('https://drive.google.com/'))
  if (!unique.length) return {}
  const runs: sheets_v4.Schema$TextFormatRun[] = []
  let value = ''
  for (const [index, url] of unique.entries()) {
    if (value) { runs.push({ startIndex: value.length, format: {} }); value += ' · ' }
    runs.push({ startIndex: value.length, format: { link: { uri: url } } })
    value += unique.length === 1 ? 'Open file' : 'File ' + (index + 1)
  }
  return { userEnteredValue: { stringValue: value }, textFormatRuns: runs }
}

export async function exportExpenses() {
  const spreadsheetId = process.env.GOOGLE_EXPENSE_EXPORT_SHEET_ID?.trim()
  if (!spreadsheetId) throw new InvoiceWorkflowError('Set a Google Sheet for expense export first.')
  if (!googleOAuthClient.credentials.refresh_token && !googleOAuthClient.credentials.access_token) {
    throw new InvoiceWorkflowError('Connect Google before exporting expenses.')
  }
  const sheets = google.sheets({ version: 'v4', auth: googleOAuthClient })
  return transaction(async (client) => {
    const { rows: [lock] } = await client.query<{ available: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS available', ['expense-export:' + spreadsheetId],
    )
    if (!lock?.available) throw new InvoiceWorkflowError('An export is already running.', 409)
    const { rows } = await client.query<Row>(`
      SELECT date, vendor, amount, currency, payer, number, original, proofs FROM (
        SELECT i.id, 'invoice' AS kind, i.invoice_date AS date, COALESCE(i.vendor_name, '') AS vendor,
          i.total::text AS amount, i.currency, i.invoice_number AS number, i.drive_file_url AS original,
          p.payer, COALESCE(p.proofs, ARRAY[]::text[]) AS proofs
        FROM invoice_register i
        LEFT JOIN LATERAL (
          SELECT string_agg(DISTINCT x.payer_name, ', ' ORDER BY x.payer_name) AS payer,
            array_agg(DISTINCT proof.url) FILTER (WHERE proof.url IS NOT NULL) AS proofs
          FROM invoice_payment_allocations a JOIN invoice_payments x ON x.id = a.payment_id
          LEFT JOIN LATERAL (
            SELECT d.drive_file_url AS url FROM invoice_payment_receipts r JOIN invoices d ON d.id = r.receipt_id
            WHERE r.payment_id = x.id
            UNION ALL
            SELECT e.receipt_url FROM standalone_expenses e WHERE e.linked_payment_id = x.id
          ) proof ON true
          WHERE a.invoice_id = i.id AND x.verified_at IS NOT NULL
        ) p ON true
        UNION ALL
        SELECT id, 'expense', payment_date::text, COALESCE(vendor, description), amount::text, currency,
          NULL, receipt_url, payer_name, CASE WHEN receipt_url IS NULL THEN ARRAY[]::text[] ELSE ARRAY[receipt_url] END
        FROM standalone_expenses WHERE linked_invoice_id IS NULL
      ) expenses ORDER BY date DESC NULLS LAST, kind, id DESC
    `)
    const values = rows.map((row, index) => ({ values: [
      { userEnteredValue: { numberValue: index + 1 } },
      cell(row.date), cell(row.vendor),
      row.amount === null ? {} : { userEnteredValue: { numberValue: Number(row.amount) },
        userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern: '#,##0.00' } } },
      cell(row.currency), cell(row.payer), cell(row.number),
      links(row.original ? [row.original] : []), links(row.proofs),
    ] }))
    const metadata = (await sheets.spreadsheets.get({ spreadsheetId,
      fields: 'spreadsheetUrl,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),developerMetadata(metadataKey))',
    }, { timeout: 20_000 })).data
    const existing = metadata.sheets?.find((tab) => tab.properties?.title === title)
    if (existing && !existing.developerMetadata?.some((entry) => entry.metadataKey === metadataKey)) {
      throw new InvoiceWorkflowError('The destination already has an Expenses tab. Choose an empty export spreadsheet.', 409)
    }
    const sheetId = existing?.properties?.sheetId ?? Math.max(0, ...(metadata.sheets ?? []).map((tab) => tab.properties?.sheetId ?? 0)) + 1
    const oldRows = existing?.properties?.gridProperties?.rowCount ?? 0
    const neededRows = Math.max(values.length + 1, oldRows, 50)
    const requests: sheets_v4.Schema$Request[] = []
    if (!existing) {
      requests.push(
        { addSheet: { properties: { sheetId, title, gridProperties: { rowCount: neededRows, columnCount: expenseExportHeaders.length, frozenRowCount: 1 } } } },
        { createDeveloperMetadata: { developerMetadata: { metadataKey, visibility: 'DOCUMENT', location: { sheetId } } } },
      )
    } else {
      const columns = existing.properties?.gridProperties?.columnCount ?? 0
      if (columns < expenseExportHeaders.length) {
        requests.push({ appendDimension: { sheetId, dimension: 'COLUMNS', length: expenseExportHeaders.length - columns } })
      }
      if (neededRows > oldRows) requests.push({ appendDimension: { sheetId, dimension: 'ROWS', length: neededRows - oldRows } })
    }
    requests.push({ updateCells: {
      range: { sheetId, startRowIndex: 0, endRowIndex: neededRows, startColumnIndex: 0, endColumnIndex: expenseExportHeaders.length },
      rows: [{ values: expenseExportHeaders.map(cell) }, ...values],
      fields: 'userEnteredValue,textFormatRuns,userEnteredFormat.numberFormat',
    } })
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }, { timeout: 20_000 })
    return { rows: values.length, url: metadata.spreadsheetUrl ? metadata.spreadsheetUrl + '#gid=' + sheetId : null }
  })
}
