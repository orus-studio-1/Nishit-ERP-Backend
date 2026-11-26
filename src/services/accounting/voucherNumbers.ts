import prisma from '../../lib/prisma';

// General ledger lines only store the id of the document that posted them. Reports show the
// document's own number instead (INV-2026-00004, PAY-..., JE-...), looked up here in one query
// per document type. Lines whose document can't be found keep showing the id.

type Lookup = (ids: string[]) => Promise<Array<{ id: string; no: string | null }>>;

const lookups: Record<string, Lookup> = {
  SALES_INVOICE: async (ids) => (await prisma.salesInvoice.findMany({ where: { id: { in: ids } }, select: { id: true, invoiceNo: true } })).map((r) => ({ id: r.id, no: r.invoiceNo })),
  PAYMENT_ENTRY: async (ids) => [
    ...(await prisma.paymentEntry.findMany({ where: { id: { in: ids } }, select: { id: true, paymentNo: true } })).map((r) => ({ id: r.id, no: r.paymentNo })),
    ...(await prisma.payment.findMany({ where: { id: { in: ids } }, select: { id: true, paymentNo: true } })).map((r) => ({ id: r.id, no: r.paymentNo })),
  ],
  CREDIT_NOTE: async (ids) => (await prisma.creditNote.findMany({ where: { id: { in: ids } }, select: { id: true, creditNoteNo: true } })).map((r) => ({ id: r.id, no: r.creditNoteNo })),
  JOURNAL_ENTRY: async (ids) => (await prisma.journalEntry.findMany({ where: { id: { in: ids } }, select: { id: true, entryNumber: true } })).map((r) => ({ id: r.id, no: r.entryNumber })),
  PURCHASE_INVOICE: async (ids) => (await prisma.purchaseInvoice.findMany({ where: { id: { in: ids } }, select: { id: true, invoiceNo: true } })).map((r) => ({ id: r.id, no: r.invoiceNo })),
  PURCHASE_RECEIPT: async (ids) => (await prisma.purchaseReceipt.findMany({ where: { id: { in: ids } }, select: { id: true, receiptNo: true } })).map((r) => ({ id: r.id, no: r.receiptNo })),
  SUPPLIER_PAYMENT: async (ids) => (await prisma.supplierPayment.findMany({ where: { id: { in: ids } }, select: { id: true, paymentNo: true } })).map((r) => ({ id: r.id, no: r.paymentNo })),
  LANDED_COST_VOUCHER: async (ids) => (await prisma.landedCostVoucher.findMany({ where: { id: { in: ids } }, select: { id: true, voucherNo: true } })).map((r) => ({ id: r.id, no: r.voucherNo })),
  PAYROLL_ENTRY: async (ids) => (await prisma.payrollEntry.findMany({ where: { id: { in: ids } }, select: { id: true, payrollNo: true } })).map((r) => ({ id: r.id, no: r.payrollNo })),
  PAYROLL_PAYMENT: async (ids) => (await prisma.payrollEntry.findMany({ where: { id: { in: ids } }, select: { id: true, payrollNo: true } })).map((r) => ({ id: r.id, no: r.payrollNo })),
  PERIOD_CLOSING: async (ids) => (await prisma.periodClosingVoucher.findMany({ where: { id: { in: ids } }, select: { id: true, closingNo: true } })).map((r) => ({ id: r.id, no: r.closingNo })),
  // Stock postings use either a stock entry's id or a stock ledger line's id (e.g. stock issued by
  // a sales invoice, whose stock ledger line carries the invoice number).
  STOCK_ENTRY: async (ids) => [
    ...(await prisma.stockEntry.findMany({ where: { id: { in: ids } }, select: { id: true, entryNo: true } })).map((r) => ({ id: r.id, no: r.entryNo })),
    ...(await prisma.stockLedgerEntry.findMany({ where: { id: { in: ids } }, select: { id: true, voucherNo: true } })).map((r) => ({ id: r.id, no: r.voucherNo })),
  ],
};

/** The document type a line belongs to; a reversal line ("Reversal of SALES_INVOICE <id>") belongs to the reversed document. */
function sourceType(row: { voucherType: string; remarks?: string | null }) {
  if (row.voucherType !== 'CANCELLATION') return row.voucherType;
  return /^Reversal of ([A-Z_]+) /.exec(row.remarks || '')?.[1] || row.voucherType;
}

/** Adds `voucherNo` (the document number, or null when unknown) to each ledger row. */
export async function withVoucherNumbers<T extends { voucherType: string; voucherId: string; remarks?: string | null }>(rows: T[]): Promise<Array<T & { voucherNo: string | null }>> {
  const idsByType = new Map<string, Set<string>>();
  for (const row of rows) {
    const type = sourceType(row);
    if (!lookups[type]) continue;
    if (!idsByType.has(type)) idsByType.set(type, new Set());
    idsByType.get(type)!.add(row.voucherId);
  }
  const numbers = new Map<string, string | null>();
  await Promise.all([...idsByType].map(async ([type, ids]) => {
    for (const { id, no } of await lookups[type]([...ids])) numbers.set(`${type}:${id}`, no);
  }));
  return rows.map((row) => ({ ...row, voucherNo: numbers.get(`${sourceType(row)}:${row.voucherId}`) ?? null }));
}
