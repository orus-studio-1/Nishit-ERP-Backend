import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { error } from '../../utils/response';
import { handlePrismaError } from '../../utils/prismaError';
import { serializeMoney } from '../../utils/invoice';
import { renderInvoicePdf } from '../../utils/pdf';
import { BASE_CURRENCY, missingExchangeRate, toBase } from './shared';
import { invoiceInclude } from './shared';

export const getInvoicePdf = async (req: Request, res: Response) => {
  try {
    const invoice = await prisma.salesInvoice.findUnique({ where: { id: req.params.id }, include: invoiceInclude });
    if (!invoice) return error(res, 'Invoice not found', 404);
    const requestedFormatId = req.query.printFormatId as string | undefined;
    const printFormat = requestedFormatId
      ? await prisma.printFormat.findFirst({ where: { id: requestedFormatId, docType: 'SALES_INVOICE', isActive: true } })
      : await prisma.printFormat.findFirst({
        where: { docType: 'SALES_INVOICE', isActive: true, isDefault: true },
        orderBy: { createdAt: 'asc' },
      });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.invoiceNo}.pdf"`);
    return res.send(renderInvoicePdf(invoice, printFormat));
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getAgingReport = async (req: Request, res: Response) => {
  try {
    const { customerId, asOfDate } = req.query as any;
    const asOf = asOfDate ? new Date(asOfDate) : new Date();
    const where: any = { status: 'SUBMITTED', paymentStatus: { not: 'PAID' } };
    if (customerId) where.customerId = customerId;
    const invoices = await prisma.salesInvoice.findMany({
      where,
      include: { customer: { select: { id: true, name: true } } },
    });

    const byCustomer = new Map<string, any>();
    // Amounts are converted to the base currency (INR) with each invoice's exchange rate, so
    // customers billed in USD and INR can be bucketed and totalled together.
    const totals = { currency: BASE_CURRENCY, current: 0, days0To30: 0, days31To60: 0, days61To90: 0, days90Plus: 0, totalOutstanding: 0, invoiceCount: 0, invoicesWithoutExchangeRate: 0 };

    for (const invoice of invoices) {
      if (serializeMoney(invoice.outstandingAmount) <= 0) continue;
      const outstanding = toBase(invoice.outstandingAmount, invoice);
      const key = invoice.customerId;
      const row = byCustomer.get(key) || {
        customerId: key,
        customerName: invoice.customer?.name || 'Unknown',
        currency: BASE_CURRENCY,
        invoicesWithoutExchangeRate: 0,
        current: 0,
        days0To30: 0,
        days31To60: 0,
        days61To90: 0,
        days90Plus: 0,
        totalOutstanding: 0,
        invoiceCount: 0,
        oldestDueDate: invoice.dueDate || invoice.date,
      };
      const dueDate = invoice.dueDate || invoice.date;
      const days = Math.floor((asOf.getTime() - dueDate.getTime()) / 86400000);
      const bucket = days <= 0 ? 'current' : days <= 30 ? 'days0To30' : days <= 60 ? 'days31To60' : days <= 90 ? 'days61To90' : 'days90Plus';
      row[bucket] += outstanding;
      row.totalOutstanding += outstanding;
      row.invoiceCount += 1;
      if (missingExchangeRate(invoice)) { row.invoicesWithoutExchangeRate += 1; totals.invoicesWithoutExchangeRate += 1; }
      if (dueDate < new Date(row.oldestDueDate)) row.oldestDueDate = dueDate;
      totals[bucket as 'current' | 'days0To30' | 'days31To60' | 'days61To90' | 'days90Plus'] += outstanding;
      totals.totalOutstanding += outstanding;
      totals.invoiceCount += 1;
      byCustomer.set(key, row);
    }

    const data = Array.from(byCustomer.values()).sort((a, b) => b.totalOutstanding - a.totalOutstanding);
    return res.json({ success: true, data, totals, asOfDate: asOf.toISOString() });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};
