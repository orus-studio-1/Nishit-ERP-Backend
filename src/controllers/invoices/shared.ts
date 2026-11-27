import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { calculateInvoiceTotals, serializeInvoice, serializeMoney } from '../../utils/invoice';
import { recalculateInvoiceAllocations } from '../../utils/erp';
import { ensureLedgerAccount, postToLedger, reverseLedgerForVoucher } from '../../services/accounting/ledger.service';

export async function nextDocumentNo(tx: any, documentType: 'SALES_INVOICE' | 'PAYMENT_ENTRY' | 'CREDIT_NOTE') {
  let series = await tx.numberingSeries.findFirst({
    where: { documentType, isActive: true, isDefault: true },
    orderBy: { createdAt: 'asc' },
  });

  if (!series) {
    const prefix = documentType === 'SALES_INVOICE' ? 'INV' : documentType === 'PAYMENT_ENTRY' ? 'PAY' : 'CN';
    series = await tx.numberingSeries.create({
      data: {
        documentType,
        name: `${prefix}-DEFAULT`,
        pattern: `${prefix}-${new Date().getFullYear()}-#####`,
        prefix,
        digits: 5,
        isDefault: true,
      },
    });
  }

  const updated = await tx.numberingSeries.update({
    where: { id: series.id },
    data: { current: { increment: 1 } },
  });

  const digits = '#'.repeat(updated.digits);
  const padded = String(updated.current).padStart(updated.digits, '0');
  return updated.pattern.replace(digits, padded);
}

export function apiStatusToWhere(status?: string) {
  if (!status) return {};
  if (status === 'DRAFT' || status === 'CANCELLED') return { status };
  if (status === 'SENT') return { status: 'SUBMITTED', paymentStatus: 'UNPAID' };
  return { status: 'SUBMITTED', paymentStatus: status };
}

// Books are kept in the base currency (INR). A foreign-currency invoice carries an exchange rate
// (rupees per 1 unit of its currency) and every ledger line it produces is converted with it.
export const BASE_CURRENCY = (process.env.BASE_CURRENCY || 'INR').toUpperCase();

/** The exchange rate to store for a document in `currency`: always 1 for the base currency;
 *  otherwise the given rate (must be a positive number), or 1 as a placeholder that must be
 *  replaced before the document is submitted. */
export function resolveExchangeRate(currency: string | null | undefined, rate: unknown): Prisma.Decimal {
  if (!currency || currency.toUpperCase() === BASE_CURRENCY) return new Prisma.Decimal(1);
  if (rate === undefined || rate === null || rate === '') return new Prisma.Decimal(1);
  const value = Number(rate);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) throw new Error(`Exchange rate must be a positive number (rupees per 1 ${currency.toUpperCase()})`);
  return new Prisma.Decimal(value);
}

/** Rupee (base-currency) value of an amount on an invoice, using the invoice's exchange rate. */
export function toBase(amount: unknown, invoice: { currency?: string | null; exchangeRate?: unknown }) {
  const value = Number(amount || 0);
  if (!invoice.currency || invoice.currency.toUpperCase() === BASE_CURRENCY) return value;
  return value * Number(invoice.exchangeRate || 1);
}

/** A foreign-currency invoice still on the placeholder rate of 1 (submitted before rates existed):
 *  its rupee value in reports is unreliable until the rate is corrected. */
export function missingExchangeRate(invoice: { currency?: string | null; exchangeRate?: unknown }) {
  return Boolean(invoice.currency) && invoice.currency!.toUpperCase() !== BASE_CURRENCY && Number(invoice.exchangeRate || 1) === 1;
}

/** Blocks submitting a foreign-currency document that still has the placeholder rate of 1. */
export function assertExchangeRateSet(currency: string | null | undefined, rate: unknown, documentLabel: string) {
  if (!currency || currency.toUpperCase() === BASE_CURRENCY) return;
  if (new Prisma.Decimal((rate as any) ?? 1).eq(1)) {
    throw new Error(`${documentLabel} is in ${currency.toUpperCase()}. Enter the exchange rate (rupees per 1 ${currency.toUpperCase()}) before submitting, so it is booked at its rupee value.`);
  }
}

export function invoiceResponse(invoice: any) {
  const serialized = serializeInvoice(invoice);
  if (serialized.status === 'SUBMITTED') {
    serialized.status = serialized.paymentStatus === 'UNPAID' ? 'SENT' : serialized.paymentStatus;
  }
  return serialized;
}

export async function normalizeInvoiceItems(tx: any, items: any[]) {
  const normalized = [];

  for (const item of items) {
    const itemCode = String(item.itemCode || '').trim();
    let product = item.productId ? await tx.product.findUnique({ where: { id: item.productId } }) : null;

    if (!product && itemCode) {
      product = await tx.product.findFirst({
        where: { sku: itemCode },
      });
    }

    if (!product) {
      const fallbackSku = itemCode || `MISC-${Date.now()}-${normalized.length + 1}`;
      const fallbackName = item.description || itemCode || 'Miscellaneous item';
      product = await tx.product.create({
        data: {
          sku: fallbackSku,
          name: fallbackName,
          description: item.description,
          type: 'SERVICE',
          salePrice: new Prisma.Decimal(item.unitPrice ?? item.rate ?? 0),
          taxRate: new Prisma.Decimal(item.taxRate ?? 0),
          isActive: true,
        },
      });
    }

    let taxTemplate = item.taxTemplateId ? await tx.taxTemplate.findFirst({
      where: { id: item.taxTemplateId, isActive: true },
      include: { lines: { orderBy: { rowOrder: 'asc' } } },
    }) : null;
    if (item.taxTemplateId && !taxTemplate) throw new Error('Selected tax template is inactive or not found');
    const templateRate = taxTemplate?.lines?.reduce((sum: Prisma.Decimal, line: any) => sum.plus(line.rate || 0), new Prisma.Decimal(0));

    normalized.push({
      ...item,
      productId: product.id,
      itemCode: itemCode || product.sku,
      description: item.description || product.description || product.name,
      unitPrice: item.unitPrice ?? item.rate ?? product.salePrice,
      taxRate: templateRate ?? item.taxRate ?? product.taxRate ?? 0,
      taxTemplateId: taxTemplate?.id || item.taxTemplateId || undefined,
    });
  }

  return normalized;
}

export async function recalculateInvoicePayment(tx: any, invoiceId: string) {
  await recalculateInvoiceAllocations(tx, invoiceId);
  return tx.salesInvoice.findUnique({ where: { id: invoiceId }, include: invoiceInclude });
}

export const invoiceInclude = {
  customer: { select: { id: true, name: true, email: true, currency: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
  assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
  salesOrder: { select: { id: true, orderNo: true } },
  deliveryNote: { select: { id: true, deliveryNo: true, status: true } },
  items: { include: { product: { select: { id: true, sku: true, name: true, type: true } }, taxTemplate: { select: { id: true, name: true, code: true } }, taxes: true } },
  taxes: true,
  payments: { orderBy: { date: 'desc' as const } },
  paymentAllocations: { include: { paymentEntry: { select: { id: true, paymentNo: true, date: true, method: true, reference: true } } } },
};

export async function postInvoiceLedger(tx: any, invoice: any, isReversal = false) {
  if (isReversal) return reverseLedgerForVoucher(tx, 'SALES_INVOICE', invoice.id, new Date());
  const ar = await ensureLedgerAccount(tx, '1100', 'Accounts Receivable', 'ASSET', { isDefaultReceivable: true });
  const sales = await ensureLedgerAccount(tx, '4000', 'Sales Revenue', 'REVENUE');
  const tax = await ensureLedgerAccount(tx, '2100', 'Tax Payable', 'LIABILITY', { isDefaultTax: true });
  const lines: any[] = [
    {
      accountId: ar.id,
      partyType: 'CUSTOMER',
      partyId: invoice.customerId,
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      debit: invoice.grandTotal,
      credit: new Prisma.Decimal(0),
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
      remarks: `${invoice.invoiceNo} receivable`,
    },
    {
      accountId: sales.id,
      partyType: 'CUSTOMER',
      partyId: invoice.customerId,
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      debit: new Prisma.Decimal(0),
      credit: invoice.subtotal,
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
      remarks: `${invoice.invoiceNo} revenue`,
    },
  ];
  if (invoice.taxAmount.gt(0)) {
    lines.push({
      accountId: tax.id,
      partyType: 'CUSTOMER',
      partyId: invoice.customerId,
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      debit: new Prisma.Decimal(0),
      credit: invoice.taxAmount,
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
      taxType: 'OUTPUT',
      remarks: `${invoice.invoiceNo} tax`,
    });
  }
  await postToLedger(tx, { voucherType: 'SALES_INVOICE', voucherId: invoice.id, voucherNo: invoice.invoiceNo, postingDate: invoice.date || new Date(), lines });
}

export async function postPaymentLedger(tx: any, payment: any, invoice: any) {
  // A payment against an invoice is booked at the invoice's rate, so it clears the receivable's
  // rupee value exactly (exchange gains/losses are not tracked separately).
  const sameCurrency = invoice && String(payment.currency || '').toUpperCase() === String(invoice.currency || '').toUpperCase();
  if (!sameCurrency && String(payment.currency || BASE_CURRENCY).toUpperCase() !== BASE_CURRENCY) {
    throw new Error(`A ${payment.currency} payment must be recorded against a ${payment.currency} invoice`);
  }
  const exchangeRate = sameCurrency ? invoice.exchangeRate : new Prisma.Decimal(1);
  const bank = await ensureLedgerAccount(tx, '1000', 'Bank / Cash', 'ASSET', { isDefaultBank: true });
  const ar = await ensureLedgerAccount(tx, '1100', 'Accounts Receivable', 'ASSET', { isDefaultReceivable: true });
  await postToLedger(tx, {
    voucherType: 'PAYMENT_ENTRY',
    voucherId: payment.id,
    voucherNo: payment.paymentNo || payment.reference || payment.id,
    postingDate: payment.date || new Date(),
    lines: [
      {
        accountId: bank.id,
        partyType: 'CUSTOMER',
        partyId: payment.customerId,
        customerId: payment.customerId,
        invoiceId: invoice?.id,
        debit: payment.amount,
        credit: new Prisma.Decimal(0),
        currency: payment.currency,
        exchangeRate,
        remarks: `${payment.paymentNo} received`,
      },
      {
        accountId: ar.id,
        partyType: 'CUSTOMER',
        partyId: payment.customerId,
        customerId: payment.customerId,
        invoiceId: invoice?.id,
        debit: new Prisma.Decimal(0),
        credit: payment.amount,
        currency: payment.currency,
        exchangeRate,
        remarks: `${payment.paymentNo} receivable settlement`,
      },
    ],
  });
}

export async function postPaymentEntryLedger(tx: any, entry: any, isReversal = false) {
  if (isReversal) return reverseLedgerForVoucher(tx, 'PAYMENT_ENTRY', entry.id, new Date());
  const bank = await ensureLedgerAccount(tx, '1000', 'Bank / Cash', 'ASSET', { isDefaultBank: true });
  const ar = await ensureLedgerAccount(tx, '1100', 'Accounts Receivable', 'ASSET', { isDefaultReceivable: true });
  const pair = (amount: Prisma.Decimal, exchangeRate: Prisma.Decimal, invoiceId?: string) => [
    { accountId: bank.id, partyType: 'CUSTOMER', partyId: entry.customerId, customerId: entry.customerId, paymentEntryId: entry.id, invoiceId, debit: amount, credit: new Prisma.Decimal(0), currency: entry.currency, exchangeRate, remarks: `${entry.paymentNo} bank receipt` },
    { accountId: ar.id, partyType: 'CUSTOMER', partyId: entry.customerId, customerId: entry.customerId, paymentEntryId: entry.id, invoiceId, debit: new Prisma.Decimal(0), credit: amount, currency: entry.currency, exchangeRate, remarks: `${entry.paymentNo} receivable settlement` },
  ];

  let lines: any[];
  if (String(entry.currency || BASE_CURRENCY).toUpperCase() === BASE_CURRENCY) {
    lines = pair(new Prisma.Decimal(entry.paidAmount), new Prisma.Decimal(1));
  } else {
    // Foreign currency: book each allocation at the rate of the invoice it settles, so the
    // receivable is cleared at the same rupee value it was booked at.
    const allocations = (entry.allocations || []).filter((a: any) => a.invoiceId && new Prisma.Decimal(a.allocatedAmount).gt(0));
    const allocated = allocations.reduce((sum: Prisma.Decimal, a: any) => sum.plus(a.allocatedAmount), new Prisma.Decimal(0));
    if (!allocations.length || allocated.lt(entry.paidAmount)) {
      throw new Error(`A ${entry.currency} payment must be fully allocated to ${entry.currency} invoices before submitting, so it can be booked at the invoices' exchange rates`);
    }
    const invoices = await tx.salesInvoice.findMany({ where: { id: { in: allocations.map((a: any) => a.invoiceId) } }, select: { id: true, invoiceNo: true, currency: true, exchangeRate: true } });
    lines = allocations.flatMap((a: any) => {
      const invoice = invoices.find((i: any) => i.id === a.invoiceId);
      if (!invoice || String(invoice.currency).toUpperCase() !== String(entry.currency).toUpperCase()) throw new Error(`A ${entry.currency} payment can only be allocated to ${entry.currency} invoices`);
      return pair(new Prisma.Decimal(a.allocatedAmount), new Prisma.Decimal(invoice.exchangeRate), invoice.id);
    });
  }
  await postToLedger(tx, { voucherType: 'PAYMENT_ENTRY', voucherId: entry.id, voucherNo: entry.paymentNo, postingDate: entry.date || new Date(), lines });
}

export function serializePaymentEntry(entry: any) {
  return {
    ...entry,
    paidAmount: serializeMoney(entry.paidAmount),
    allocatedAmount: serializeMoney(entry.allocatedAmount),
    unallocatedAmount: serializeMoney(entry.unallocatedAmount),
    allocations: entry.allocations?.map((allocation: any) => ({
      ...allocation,
      allocatedAmount: serializeMoney(allocation.allocatedAmount),
    })),
  };
}
