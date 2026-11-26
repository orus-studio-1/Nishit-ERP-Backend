import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { success } from '../../utils/response';
import { handlePrismaError } from '../../utils/prismaError';
import { serializeInvoice } from '../../utils/invoice';
import { BASE_CURRENCY, missingExchangeRate, toBase } from '../invoices/shared';

// All report totals are in the base currency (INR): each invoice's amounts are converted with the
// invoice's own exchange rate before they are added up, so USD and INR invoices can be summed.
// Invoices still in a foreign currency at the placeholder rate of 1 are counted in
// `totals.invoicesWithoutExchangeRate` so the report can warn about them.

function dateWhere(fromDate?: string, toDate?: string) {
  return fromDate || toDate ? { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...(toDate ? { lte: new Date(toDate) } : {}) } : undefined;
}

export const getOutstandingInvoices = async (req: Request, res: Response) => {
  try {
    const { customerId, fromDate, toDate, overdue, search } = req.query as any;
    const where: any = { status: 'SUBMITTED', outstandingAmount: { gt: 0 } };
    if (customerId) where.customerId = customerId;
    const date = dateWhere(fromDate, toDate);
    if (date) where.date = date;
    if (overdue === 'true') where.dueDate = { lt: new Date() };
    if (search) where.OR = [
      { invoiceNo: { contains: search, mode: 'insensitive' } },
      { customer: { name: { contains: search, mode: 'insensitive' } } },
    ];
    const invoices = await prisma.salesInvoice.findMany({
      where,
      include: { customer: { select: { name: true } } },
      orderBy: { dueDate: 'asc' },
    });
    const rows = invoices.map((invoice) => {
      const serialized = serializeInvoice(invoice);
      const dueDate = invoice.dueDate || invoice.date;
      return {
        ...serialized,
        daysOverdue: Math.max(0, Math.floor((Date.now() - dueDate.getTime()) / 86400000)),
        // The row keeps its own currency; these are its rupee values, which the totals use.
        baseGrandTotal: toBase(invoice.grandTotal, invoice),
        baseAmountPaid: toBase(invoice.amountPaid, invoice),
        baseOutstandingAmount: toBase(invoice.outstandingAmount, invoice),
        exchangeRateMissing: missingExchangeRate(invoice),
      };
    });
    const totals = rows.reduce((acc: any, invoice: any) => {
      acc.invoiceCount += 1;
      acc.grandTotal += invoice.baseGrandTotal;
      acc.amountPaid += invoice.baseAmountPaid;
      acc.outstandingAmount += invoice.baseOutstandingAmount;
      acc.overdueOutstanding += invoice.daysOverdue > 0 ? invoice.baseOutstandingAmount : 0;
      if (invoice.exchangeRateMissing) acc.invoicesWithoutExchangeRate += 1;
      return acc;
    }, { currency: BASE_CURRENCY, invoiceCount: 0, grandTotal: 0, amountPaid: 0, outstandingAmount: 0, overdueOutstanding: 0, invoicesWithoutExchangeRate: 0 });
    return success(res, { rows, totals });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getRevenueByCustomer = async (req: Request, res: Response) => {
  try {
    const { customerId, fromDate, toDate } = req.query as any;
    const where: any = { status: 'SUBMITTED' };
    if (customerId) where.customerId = customerId;
    const date = dateWhere(fromDate, toDate);
    if (date) where.date = date;
    const invoices = await prisma.salesInvoice.findMany({ where, include: { customer: { select: { id: true, name: true } } } });
    const rows = new Map<string, any>();
    invoices.forEach((invoice) => {
      const key = invoice.customerId;
      const row = rows.get(key) || { customerId: key, customerName: invoice.customer?.name || 'Unknown', currency: BASE_CURRENCY, revenue: 0, subtotal: 0, taxAmount: 0, amountPaid: 0, outstandingAmount: 0, invoiceCount: 0, invoicesWithoutExchangeRate: 0, lastInvoiceDate: null };
      row.subtotal += toBase(invoice.subtotal, invoice);
      row.taxAmount += toBase(invoice.taxAmount, invoice);
      row.revenue += toBase(invoice.grandTotal, invoice);
      row.amountPaid += toBase(invoice.amountPaid, invoice);
      row.outstandingAmount += toBase(invoice.outstandingAmount, invoice);
      if (missingExchangeRate(invoice)) row.invoicesWithoutExchangeRate += 1;
      row.invoiceCount += 1;
      row.lastInvoiceDate = !row.lastInvoiceDate || invoice.date > new Date(row.lastInvoiceDate) ? invoice.date : row.lastInvoiceDate;
      rows.set(key, row);
    });
    const data = Array.from(rows.values()).map((row) => ({ ...row, averageInvoiceValue: row.invoiceCount ? row.revenue / row.invoiceCount : 0 })).sort((a, b) => b.revenue - a.revenue);
    const totals = data.reduce((acc: any, row: any) => {
      acc.customerCount += 1;
      acc.invoiceCount += row.invoiceCount;
      acc.revenue += row.revenue;
      acc.amountPaid += row.amountPaid;
      acc.outstandingAmount += row.outstandingAmount;
      acc.invoicesWithoutExchangeRate += row.invoicesWithoutExchangeRate;
      return acc;
    }, { currency: BASE_CURRENCY, customerCount: 0, invoiceCount: 0, revenue: 0, amountPaid: 0, outstandingAmount: 0, invoicesWithoutExchangeRate: 0 });
    return success(res, { rows: data, totals });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getRevenueByItem = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate, customerId, search } = req.query as any;
    const invoiceWhere: any = { status: 'SUBMITTED' };
    if (customerId) invoiceWhere.customerId = customerId;
    const date = dateWhere(fromDate, toDate);
    if (date) invoiceWhere.date = date;
    const where: any = { salesInvoice: invoiceWhere };
    if (search) where.OR = [
      { itemCode: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
      { product: { name: { contains: search, mode: 'insensitive' } } },
      { product: { sku: { contains: search, mode: 'insensitive' } } },
    ];
    const items = await prisma.salesInvoiceItem.findMany({
      where,
      include: { product: { select: { sku: true, name: true } }, salesInvoice: { select: { id: true, customerId: true, status: true, currency: true, exchangeRate: true } } },
    });
    const rows = new Map<string, any>();
    items.forEach((item: any) => {
      const row = rows.get(item.productId) || { productId: item.productId, sku: item.product?.sku, name: item.product?.name, currency: BASE_CURRENCY, quantity: 0, netAmount: 0, taxAmount: 0, revenue: 0, invoiceCount: 0, customerCount: 0, _invoices: new Set(), _customers: new Set(), _unconverted: new Set() };
      row.quantity += Number(item.quantity || 0);
      row.netAmount += toBase(item.netAmount, item.salesInvoice);
      row.taxAmount += toBase(item.taxAmount, item.salesInvoice);
      row.revenue += toBase(item.total, item.salesInvoice);
      if (missingExchangeRate(item.salesInvoice)) row._unconverted.add(item.salesInvoice.id);
      row._invoices.add(item.salesInvoice.id);
      row._customers.add(item.salesInvoice.customerId);
      rows.set(item.productId, row);
    });
    const data = Array.from(rows.values()).map((row) => {
      row.invoiceCount = row._invoices.size;
      row.customerCount = row._customers.size;
      row.invoicesWithoutExchangeRate = row._unconverted.size;
      delete row._invoices;
      delete row._customers;
      delete row._unconverted;
      row.averageRate = row.quantity ? row.netAmount / row.quantity : 0;
      return row;
    }).sort((a, b) => b.revenue - a.revenue);
    const totals = data.reduce((acc: any, row: any) => {
      acc.itemCount += 1;
      acc.quantity += row.quantity;
      acc.netAmount += row.netAmount;
      acc.taxAmount += row.taxAmount;
      acc.revenue += row.revenue;
      return acc;
    }, { currency: BASE_CURRENCY, itemCount: 0, quantity: 0, netAmount: 0, taxAmount: 0, revenue: 0, invoicesWithoutExchangeRate: new Set(items.filter((i: any) => missingExchangeRate(i.salesInvoice)).map((i: any) => i.salesInvoice.id)).size });
    return success(res, { rows: data, totals });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getRevenueByPeriod = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate, groupBy = 'month' } = req.query as any;
    const where: any = { status: 'SUBMITTED' };
    const date = dateWhere(fromDate, toDate);
    if (date) where.date = date;
    const invoices = await prisma.salesInvoice.findMany({ where, orderBy: { date: 'asc' } });
    const rows = new Map<string, any>();
    invoices.forEach((invoice) => {
      const dateValue = new Date(invoice.date);
      const year = dateValue.getFullYear();
      const month = dateValue.getMonth() + 1;
      const quarter = Math.floor(dateValue.getMonth() / 3) + 1;
      const key = groupBy === 'year' ? `${year}` : groupBy === 'quarter' ? `${year}-Q${quarter}` : `${year}-${String(month).padStart(2, '0')}`;
      const row = rows.get(key) || { period: key, currency: BASE_CURRENCY, invoiceCount: 0, subtotal: 0, taxAmount: 0, revenue: 0, amountPaid: 0, outstandingAmount: 0, invoicesWithoutExchangeRate: 0 };
      row.invoiceCount += 1;
      row.subtotal += toBase(invoice.subtotal, invoice);
      row.taxAmount += toBase(invoice.taxAmount, invoice);
      row.revenue += toBase(invoice.grandTotal, invoice);
      row.amountPaid += toBase(invoice.amountPaid, invoice);
      row.outstandingAmount += toBase(invoice.outstandingAmount, invoice);
      if (missingExchangeRate(invoice)) row.invoicesWithoutExchangeRate += 1;
      rows.set(key, row);
    });
    const data = Array.from(rows.values());
    const totals = data.reduce((acc: any, row: any) => {
      acc.periodCount += 1;
      acc.invoiceCount += row.invoiceCount;
      acc.revenue += row.revenue;
      acc.amountPaid += row.amountPaid;
      acc.outstandingAmount += row.outstandingAmount;
      acc.invoicesWithoutExchangeRate += row.invoicesWithoutExchangeRate;
      return acc;
    }, { currency: BASE_CURRENCY, periodCount: 0, invoiceCount: 0, revenue: 0, amountPaid: 0, outstandingAmount: 0, invoicesWithoutExchangeRate: 0 });
    return success(res, { rows: data, totals });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};
