import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { success, paginated, error } from '../utils/response';
import { handlePrismaError } from '../utils/prismaError';
import { generateJournalNo } from '../utils/generate';
import { postToLedger, reverseLedgerForVoucher } from '../services/accounting/ledger.service';
import { pickDefined } from '../utils/payload';
import { paginateQuery, respondPaginated } from '../utils/pagination';
import { withVoucherNumbers } from '../services/accounting/voucherNumbers';
import { withRowLock } from '../utils/withRowLock';
import { businessDay, calendarDayEnd, calendarDayStart, monthlyPeriods } from '../services/accounting/fiscalCalendar';

function lineTotals(lines: any[] = []) {
  return lines.reduce((acc, line) => ({ debit: acc.debit + Number(line.debit || 0), credit: acc.credit + Number(line.credit || 0) }), { debit: 0, credit: 0 });
}

function validateJournalPayload(lines: any[] = []) {
  if (!Array.isArray(lines) || !lines.length) return 'At least one journal line is required';
  const totals = lineTotals(lines);
  if (Math.abs(totals.debit - totals.credit) > 0.000001) return 'Total debit must equal total credit';
  if (totals.debit <= 0) return 'Journal entry amount must be greater than zero';
  for (const line of lines) {
    if (Number(line.debit || 0) < 0 || Number(line.credit || 0) < 0) return 'Debit and credit cannot be negative';
    if (Number(line.debit || 0) > 0 && !line.debitAccountId) return 'Debit account is required for debit lines';
    if (Number(line.credit || 0) > 0 && !line.creditAccountId) return 'Credit account is required for credit lines';
  }
  return null;
}

// ---- ACCOUNTS ----
export const getAccounts = async (req: Request, res: Response) => {
  try {
    const { type, search } = req.query as any;
    const where: any = {};
    if (type) where.type = type;
    if (search) where.name = { contains: search, mode: 'insensitive' };

    const accounts = await prisma.account.findMany({
      where,
      include: { parent: { select: { name: true, code: true } }, children: { select: { id: true, name: true, code: true } } },
      orderBy: { code: 'asc' },
    });
    return success(res, accounts);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getAccount = async (req: Request, res: Response) => {
  try {
    const account = await prisma.account.findUnique({
      where: { id: req.params.id },
      include: { parent: true, children: true },
    });
    if (!account) return error(res, 'Account not found', 404);
    return success(res, account);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createAccount = async (req: Request, res: Response) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase();
    const name = String(req.body.name || '').trim();
    const type = String(req.body.type || '').toUpperCase();
    const validTypes = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];
    if (!code || !name || !type) return error(res, 'Code, name and type are required.', 400);
    if (!validTypes.includes(type)) return error(res, 'Select a valid account type.', 400);

    let frozenTillDate: Date | null = null;
    if (req.body.freezeAccount && req.body.frozenTillDate) {
      frozenTillDate = new Date(`${String(req.body.frozenTillDate).slice(0, 10)}T00:00:00.000Z`);
      if (Number.isNaN(frozenTillDate.getTime())) return error(res, 'Frozen Till must be a valid date.', 400);
    }

    const parentId = req.body.parentId ? String(req.body.parentId) : null;
    if (parentId) {
      const parent = await prisma.account.findFirst({ where: { id: parentId } });
      if (!parent) return error(res, 'The selected parent account does not exist.', 400);
      if (!parent.isGroup) return error(res, 'The selected parent must be a group account.', 400);
    }

    const account = await prisma.account.create({
      data: {
        code,
        name,
        type: type as any,
        rootType: type as any,
        subType: req.body.subType ? String(req.body.subType).trim() : null,
        parentId,
        description: req.body.description ? String(req.body.description).trim() : null,
        currency: String(req.body.currency || 'INR').trim().toUpperCase(),
        isGroup: Boolean(req.body.isGroup),
        freezeAccount: Boolean(req.body.freezeAccount),
        frozenTillDate,
        isDefaultCash: Boolean(req.body.isDefaultCash),
        isDefaultBank: Boolean(req.body.isDefaultBank),
        isDefaultReceivable: Boolean(req.body.isDefaultReceivable),
        isDefaultPayable: Boolean(req.body.isDefaultPayable),
        isDefaultTax: Boolean(req.body.isDefaultTax),
        isDefaultRoundOff: Boolean(req.body.isDefaultRoundOff),
        isDefaultRetainedEarnings: Boolean(req.body.isDefaultRetainedEarnings),
      },
    });
    return success(res, account, 'Account created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const updateAccount = async (req: Request, res: Response) => {
  try {
    const data = pickDefined(req.body, ['code', 'name', 'type', 'subType', 'parentId', 'description', 'rootType', 'isGroup', 'freezeAccount', 'frozenTillDate', 'isDefaultCash', 'isDefaultBank', 'isDefaultReceivable', 'isDefaultPayable', 'isDefaultTax', 'isDefaultRoundOff', 'isDefaultRetainedEarnings', 'isActive', 'currency']);
    const account = await prisma.account.update({ where: { id: req.params.id }, data: data as any });
    return success(res, account, 'Account updated');
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const deleteAccount = async (req: Request, res: Response) => {
  try {
    await prisma.account.delete({ where: { id: req.params.id } });
    return success(res, null, 'Account deleted');
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

// ---- JOURNAL ENTRIES ----
export const getJournalEntries = async (req: Request, res: Response) => {
  try {
    const { status, search } = req.query as any;
    const where: any = {};
    if (status) where.status = status;
    if (search) where.OR = [
      { entryNumber: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
    ];

    return respondPaginated(res, prisma.journalEntry, req, { where, include: { lines: { include: { debitAccount: true, creditAccount: true } } }, orderBy: { date: 'desc' } });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getJournalEntry = async (req: Request, res: Response) => {
  try {
    const entry = await prisma.journalEntry.findUnique({
      where: { id: req.params.id },
      include: { lines: { include: { debitAccount: true, creditAccount: true } } },
    });
    if (!entry) return error(res, 'Journal entry not found', 404);
    return success(res, entry);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createJournalEntry = async (req: Request, res: Response) => {
  try {
    const { date, description, reference, lines } = req.body;
    const validation = validateJournalPayload(lines);
    if (validation) return error(res, validation, 400);
    const entryNumber = await generateJournalNo();

    const totalDebit = lines.reduce((s: number, l: any) => s + (l.debit || 0), 0);
    const totalCredit = lines.reduce((s: number, l: any) => s + (l.credit || 0), 0);

    const entry = await prisma.journalEntry.create({
      data: {
        entryNumber,
        date: new Date(date),
        description,
        reference,
        referenceType: req.body.referenceType,
        referenceId: req.body.referenceId,
        entryType: req.body.entryType || 'STANDARD',
        totalDebit,
        totalCredit,
        lines: { create: lines },
      },
      include: { lines: { include: { debitAccount: true, creditAccount: true } } },
    });
    return success(res, entry, 'Journal entry created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const postJournalEntry = async (req: Request, res: Response) => {
  try {
    const entry = await prisma.$transaction(async (tx) => {
      await withRowLock(tx, 'JournalEntry', req.params.id);
      const existing = await tx.journalEntry.findUnique({ where: { id: req.params.id }, include: { lines: true } });
      if (!existing) throw new Error('Entry not found');
      if (existing.status !== 'DRAFT' && existing.status !== 'PENDING_APPROVAL') throw new Error('Only draft entries can be posted');
      const validation = validateJournalPayload(existing.lines);
      if (validation) throw new Error(validation);
      const context = await postToLedger(tx, {
        voucherType: 'JOURNAL_ENTRY',
        voucherId: existing.id,
        voucherNo: existing.entryNumber,
        postingDate: existing.date,
        lines: existing.lines.flatMap((line: any) => {
          const rows = [];
          if (Number(line.debit) > 0) rows.push({ accountId: line.debitAccountId, debit: line.debit, credit: 0, currency: line.currency, exchangeRate: line.exchangeRate, costCenterId: line.costCenterId, voucherLineId: line.id, remarks: line.description || existing.description });
          if (Number(line.credit) > 0) rows.push({ accountId: line.creditAccountId, debit: 0, credit: line.credit, currency: line.currency, exchangeRate: line.exchangeRate, costCenterId: line.costCenterId, voucherLineId: line.id, remarks: line.description || existing.description });
          return rows;
        }),
      });
      return tx.journalEntry.update({
        where: { id: existing.id },
        data: { status: 'POSTED', fiscalYearId: context.fiscalYearId, periodId: context.periodId },
        include: { lines: { include: { debitAccount: true, creditAccount: true } } },
      });
    });
    return success(res, entry, 'Journal entry posted');
  } catch (err: any) {
    if (err.message) return error(res, err.message, err.message.includes('not found') ? 404 : 400);
    return handlePrismaError(res, err);
  }
};

export const cancelJournalEntry = async (req: Request, res: Response) => {
  try {
    const entry = await prisma.$transaction(async (tx) => {
      await withRowLock(tx, 'JournalEntry', req.params.id);
      const existing = await tx.journalEntry.findUnique({ where: { id: req.params.id } });
      if (!existing) throw new Error('Entry not found');
      if (existing.status !== 'POSTED') throw new Error('Only posted entries can be cancelled');
      await reverseLedgerForVoucher(tx, 'JOURNAL_ENTRY', existing.id, new Date());
      return tx.journalEntry.update({ where: { id: existing.id }, data: { status: 'CANCELLED' } });
    });
    return success(res, entry, 'Journal entry cancelled');
  } catch (err: any) {
    if (err.message) return error(res, err.message, err.message.includes('not found') ? 404 : 400);
    return handlePrismaError(res, err);
  }
};

export const deleteJournalEntry = async (req: Request, res: Response) => {
  try {
    const entry = await prisma.journalEntry.findUnique({ where: { id: req.params.id } });
    if (!entry) return error(res, 'Entry not found', 404);
    // Only drafts can be deleted. A posted entry must be cancelled (which reverses it); a cancelled
    // entry is kept as the record of that reversal, since its ledger lines point to it.
    if (entry.status === 'POSTED') return error(res, 'A posted journal entry cannot be deleted. Cancel it instead; cancelling reverses its ledger entries.', 400, undefined, 'JOURNAL_POSTED');
    if (entry.status === 'CANCELLED') return error(res, 'A cancelled journal entry cannot be deleted. It is kept as the audit record of the reversal.', 400, undefined, 'JOURNAL_CANCELLED');
    await prisma.journalEntry.delete({ where: { id: req.params.id } });
    return success(res, null, 'Journal entry deleted');
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

// ---- FISCAL YEARS ----
export const getFiscalYears = async (req: Request, res: Response) => {
  try {
    const years = await prisma.fiscalYear.findMany({ include: { periods: true }, orderBy: { startDate: 'desc' } });
    return success(res, years);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createFiscalYear = async (req: Request, res: Response) => {
  try {
    const { name, startDate, endDate } = req.body;
    if (!name || !startDate || !endDate) return error(res, 'Name, start date and end date are required', 400);
    let start: Date, end: Date;
    try {
      start = calendarDayStart(startDate);
      end = calendarDayEnd(endDate);
    } catch {
      return error(res, 'Start and end dates must be valid dates', 400, undefined, 'FISCAL_YEAR_INVALID_DATE');
    }
    if (start >= end) return error(res, 'The fiscal year start date must be before its end date', 400, undefined, 'FISCAL_YEAR_START_AFTER_END');
    const days = Math.round((end.getTime() + 1 - start.getTime()) / 86_400_000);
    if (days > 549) return error(res, 'A fiscal year cannot be longer than 18 months', 400, undefined, 'FISCAL_YEAR_TOO_LONG');
    const overlap = await prisma.fiscalYear.findFirst({ where: { isActive: true, startDate: { lte: end }, endDate: { gte: start } }, select: { name: true } });
    if (overlap) return error(res, `These dates overlap fiscal year ${overlap.name}. Fiscal years cannot overlap.`, 409, undefined, 'FISCAL_YEAR_OVERLAP');
    const data = pickDefined(req.body, ['name', 'isActive', 'isClosed', 'companyId']) as any;
    const year = await prisma.fiscalYear.create({ data: { ...data, name: String(name).trim(), startDate: start, endDate: end, periods: { create: monthlyPeriods(start, end) } }, include: { periods: true } });
    return success(res, year, 'Fiscal year created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const updatePeriod = async (req: Request, res: Response) => {
  try {
    const period = await prisma.period.update({ where: { id: req.params.id }, data: pickDefined(req.body, ['name', 'startDate', 'endDate', 'fiscalYearId', 'isClosed']) as any });
    return success(res, period, 'Period updated');
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getCostCenters = async (_req: Request, res: Response) => {
  try {
    const items = await prisma.costCenter.findMany({ include: { parent: true, children: true }, orderBy: { code: 'asc' } });
    return success(res, items);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createCostCenter = async (req: Request, res: Response) => {
  try {
    if (!req.body.code || !req.body.name) return error(res, 'code and name are required', 400);
    const item = await prisma.costCenter.create({ data: pickDefined(req.body, ['code', 'name', 'parentId', 'isGroup', 'isActive']) as any });
    return success(res, item, 'Cost center created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getBudgets = async (req: Request, res: Response) => {
  try {
    const budgets = await prisma.budget.findMany({
      where: req.query.fiscalYearId ? { fiscalYearId: String(req.query.fiscalYearId) } : {},
      include: { account: true, costCenter: true },
      orderBy: { createdAt: 'desc' },
    });
    return success(res, budgets);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createBudget = async (req: Request, res: Response) => {
  try {
    const { fiscalYearId, accountId, amount } = req.body;
    if (!fiscalYearId || !accountId || amount === undefined || amount === null || amount === '') return error(res, 'Fiscal year, account and amount are required', 400);
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return error(res, 'Budget amount must be greater than zero', 400, undefined, 'BUDGET_AMOUNT_INVALID');
    const [year, account] = await Promise.all([
      prisma.fiscalYear.findUnique({ where: { id: fiscalYearId }, select: { id: true } }),
      prisma.account.findUnique({ where: { id: accountId }, select: { id: true, isGroup: true } }),
    ]);
    if (!year) return error(res, 'Fiscal year not found', 404);
    if (!account) return error(res, 'Account not found', 404);
    const budget = await prisma.budget.create({ data: { ...pickDefined(req.body, ['fiscalYearId', 'accountId', 'costCenterId', 'companyId', 'periodId', 'enforce']), amount: value } as any });
    return success(res, budget, 'Budget created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getGLEntries = async (req: Request, res: Response) => {
  try {
    const { accountId, fromDate, toDate, voucherType, partyType, partyId, costCenterId } = req.query as any;
    const where: any = {};
    if (accountId) where.accountId = accountId;
    if (voucherType) where.voucherType = voucherType;
    if (partyType) where.partyType = partyType;
    if (partyId) where.partyId = partyId;
    if (costCenterId) where.costCenterId = costCenterId;
    if (fromDate || toDate) where.postingDate = { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...(toDate ? { lte: new Date(toDate) } : {}) };
    const { items, total, page, limit } = await paginateQuery(prisma.generalLedgerEntry, req, { where, include: { account: true, costCenter: true }, orderBy: [{ postingDate: 'desc' }, { createdAt: 'desc' }], defaultLimit: 50 });
    return paginated(res, await withVoucherNumbers(items as any[]), total, page, limit);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

// ---- REPORTS ----
export const getTrialBalance = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate, asOf } = req.query as any;
    const dateWhere: any = {};
    if (fromDate || toDate || asOf) dateWhere.postingDate = { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...((toDate || asOf) ? { lte: new Date(toDate || asOf) } : {}) };
    const accounts = await prisma.account.findMany({
      where: { isActive: true },
      include: {
        ledgerEntries: { where: { ...dateWhere, isCancelled: false }, select: { debitBase: true, creditBase: true } },
      },
      orderBy: { code: 'asc' },
    });

    const report = accounts.map(acc => {
      const debit = acc.ledgerEntries.reduce((s, l) => s + Number(l.debitBase), 0);
      const credit = acc.ledgerEntries.reduce((s, l) => s + Number(l.creditBase), 0);
      // Net balance for the period: positive = debit balance, negative = credit balance.
      const balance = Math.round((debit - credit) * 100) / 100;
      return {
      id: acc.id,
      accountCode: acc.code,
      accountName: acc.name,
      accountType: acc.type,
      code: acc.code,
      name: acc.name,
      type: acc.type,
      debit: acc.ledgerEntries.reduce((s, l) => s + Number(l.debitBase), 0),
      credit: acc.ledgerEntries.reduce((s, l) => s + Number(l.creditBase), 0),
      totalDebit: acc.ledgerEntries.reduce((s, l) => s + Number(l.debitBase), 0),
      totalCredit: acc.ledgerEntries.reduce((s, l) => s + Number(l.creditBase), 0),
      balance,
      balanceSide: balance > 0 ? 'Dr' : balance < 0 ? 'Cr' : '',
      };
    });

    return success(res, report);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getProfitAndLoss = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate, costCenterId } = req.query as any;
    // The year-end closing voucher moves income and expense to retained earnings; leaving it out keeps
    // the P&L of a closed year showing the year's real result.
    const where: any = { isCancelled: false, voucherType: { not: 'PERIOD_CLOSING' }, account: { type: { in: ['REVENUE', 'EXPENSE'] } } };
    if (costCenterId) where.costCenterId = costCenterId;
    if (fromDate || toDate) where.postingDate = { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...(toDate ? { lte: new Date(toDate) } : {}) };
    const rows = await prisma.generalLedgerEntry.findMany({ where, include: { account: true } });
    const byAccount = new Map<string, any>();
    rows.forEach((row: any) => {
      const current = byAccount.get(row.accountId) || { accountCode: row.account.code, accountName: row.account.name, accountType: row.account.type, amount: 0 };
      const signed = row.account.type === 'REVENUE' ? Number(row.creditBase) - Number(row.debitBase) : Number(row.debitBase) - Number(row.creditBase);
      current.amount += signed;
      byAccount.set(row.accountId, current);
    });
    const lines = Array.from(byAccount.values());
    const income = lines.filter((l) => l.accountType === 'REVENUE').reduce((s, l) => s + l.amount, 0);
    const expense = lines.filter((l) => l.accountType === 'EXPENSE').reduce((s, l) => s + l.amount, 0);
    return success(res, { lines, income, expense, netProfit: income - expense });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getBalanceSheet = async (req: Request, res: Response) => {
  try {
    const asOf = req.query.asOf ? new Date(String(req.query.asOf)) : new Date();
    const accounts = await prisma.account.findMany({
      where: { type: { in: ['ASSET', 'LIABILITY', 'EQUITY'] }, isActive: true },
      include: { ledgerEntries: { where: { postingDate: { lte: asOf }, isCancelled: false } } },
      orderBy: { code: 'asc' },
    });
    const lines = accounts.map((account: any) => {
      const balance = account.ledgerEntries.reduce((s: number, row: any) => s + Number(row.debitBase) - Number(row.creditBase), 0);
      return { accountCode: account.code, accountName: account.name, accountType: account.type, balance: account.type === 'ASSET' ? balance : -balance };
    });
    return success(res, {
      asOf,
      assets: lines.filter((l) => l.accountType === 'ASSET'),
      liabilities: lines.filter((l) => l.accountType === 'LIABILITY'),
      equity: lines.filter((l) => l.accountType === 'EQUITY'),
    });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getCashFlow = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate } = req.query as any;
    const where: any = { isCancelled: false, account: { OR: [{ isDefaultCash: true }, { isDefaultBank: true }, { subType: { contains: 'Cash', mode: 'insensitive' } }] } };
    if (fromDate || toDate) where.postingDate = { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...(toDate ? { lte: new Date(toDate) } : {}) };
    const rows = await prisma.generalLedgerEntry.findMany({ where, include: { account: true } });
    const netCashFlow = rows.reduce((s: number, row: any) => s + Number(row.debitBase) - Number(row.creditBase), 0);
    return success(res, { netCashFlow, lines: rows });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getBudgetVsActual = async (req: Request, res: Response) => {
  try {
    const budgets = await prisma.budget.findMany({ where: req.query.fiscalYearId ? { fiscalYearId: String(req.query.fiscalYearId) } : {}, include: { account: true, costCenter: true } });
    const rows = [];
    for (const budget of budgets as any[]) {
      // Actuals are the budget's own fiscal year, without the year-end closing entries (which zero the P&L accounts).
      const entries = await prisma.generalLedgerEntry.findMany({ where: { accountId: budget.accountId, costCenterId: budget.costCenterId || undefined, fiscalYearId: budget.fiscalYearId, isCancelled: false, voucherType: { not: 'PERIOD_CLOSING' } } });
      const actual = entries.reduce((s: number, row: any) => s + Number(row.debitBase) - Number(row.creditBase), 0);
      rows.push({ account: budget.account, costCenter: budget.costCenter, budget: Number(budget.amount), actual, variance: Number(budget.amount) - actual });
    }
    return success(res, rows);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createBankStatementLine = async (req: Request, res: Response) => {
  try {
    const { accountId, statementDate, description } = req.body;
    if (!accountId || !statementDate || !description) return error(res, 'accountId, statementDate and description are required', 400);
    const line = await prisma.bankStatementLine.create({ data: { ...req.body, statementDate: new Date(statementDate) } });
    return success(res, line, 'Bank statement line created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getBankStatementLines = async (req: Request, res: Response) => {
  try {
    const lines = await prisma.bankStatementLine.findMany({ where: req.query.accountId ? { accountId: String(req.query.accountId) } : {}, include: { account: true }, orderBy: { statementDate: 'desc' } });
    return success(res, lines);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const reconcileBankLine = async (req: Request, res: Response) => {
  try {
    const ledgerEntryId = String(req.body.ledgerEntryId || '');
    if (!ledgerEntryId) return error(res, 'Choose the ledger entry to match', 400);
    const result = await prisma.$transaction(async (tx) => {
      // A statement line can only be matched to an unmatched, uncancelled ledger entry of the same
      // bank account for the same amount (money in = debit, money out = credit).
      const line = await tx.bankStatementLine.findUnique({ where: { id: req.params.id } });
      if (!line) throw new Error('Bank statement line not found');
      if (line.isReconciled) throw new Error('This statement line is already reconciled');
      const entry = await tx.generalLedgerEntry.findUnique({ where: { id: ledgerEntryId } });
      if (!entry || entry.isCancelled) throw new Error('Ledger entry not found or cancelled');
      if (entry.accountId !== line.accountId) throw new Error('The ledger entry belongs to a different account than the statement line');
      if (entry.reconciliationStatus === 'RECONCILED') throw new Error('This ledger entry is already matched to another statement line');
      const lineAmount = Number(line.debit || 0) - Number(line.credit || 0);
      const entryAmount = Number(entry.debitBase) - Number(entry.creditBase);
      if (Math.abs(lineAmount - entryAmount) > 0.005) throw new Error(`Amounts differ: statement line ${lineAmount.toFixed(2)}, ledger entry ${entryAmount.toFixed(2)}`);
      const matched = await tx.bankStatementLine.update({ where: { id: line.id }, data: { matchedLedgerEntryId: entry.id, isReconciled: true } });
      await tx.generalLedgerEntry.update({ where: { id: entry.id }, data: { reconciliationStatus: 'RECONCILED', bankStatementLineId: line.id } });
      return matched;
    });
    return success(res, result, 'Bank line reconciled');
  } catch (err: any) {
    if (err.message && !err.code) return error(res, err.message, err.message.includes('not found') ? 404 : 400);
    return handlePrismaError(res, err);
  }
};

export const getBankReconciliation = async (req: Request, res: Response) => {
  try {
    const accountId = String(req.query.accountId || '');
    if (!accountId) return error(res, 'accountId is required', 400);
    const [gl, bank] = await Promise.all([
      prisma.generalLedgerEntry.findMany({ where: { accountId, isCancelled: false }, include: { account: true } }),
      prisma.bankStatementLine.findMany({ where: { accountId } }),
    ]);
    const bookBalance = gl.reduce((s: number, row: any) => s + Number(row.debitBase) - Number(row.creditBase), 0);
    const bankBalance = bank.reduce((s: number, row: any) => s + Number(row.debit) - Number(row.credit), 0);
    const unreconciledGL = await withVoucherNumbers(gl.filter((row: any) => row.reconciliationStatus !== 'RECONCILED').sort((a: any, b: any) => b.postingDate.getTime() - a.postingDate.getTime()) as any[]);
    return success(res, {
      bookBalance,
      bankBalance,
      difference: bankBalance - bookBalance,
      matchedLines: bank.filter((row: any) => row.isReconciled).length,
      totalLines: bank.length,
      unreconciledGL,
      unreconciledBank: bank.filter((row: any) => !row.isReconciled),
    });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getArApLedger = async (req: Request, res: Response) => {
  try {
    const partyType = (req.query.partyType as any) || 'CUSTOMER';
    const rows = await prisma.generalLedgerEntry.findMany({ where: { partyType, isCancelled: false }, include: { account: true }, orderBy: { postingDate: 'desc' } });
    const grouped = new Map<string, any>();
    rows.forEach((row: any) => {
      const key = row.partyId || row.customerId || 'UNKNOWN';
      const current = grouped.get(key) || { partyId: key, debit: 0, credit: 0, outstanding: 0, entries: [] };
      current.debit += Number(row.debitBase);
      current.credit += Number(row.creditBase);
      current.outstanding = current.debit - current.credit;
      current.entries.push(row);
      grouped.set(key, current);
    });
    return success(res, Array.from(grouped.values()));
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getTaxLedger = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate } = req.query as any;
    const where: any = { isCancelled: false, OR: [{ taxType: { not: null } }, { account: { isDefaultTax: true } }] };
    if (fromDate || toDate) where.postingDate = { ...(fromDate ? { gte: new Date(fromDate) } : {}), ...(toDate ? { lte: new Date(toDate) } : {}) };
    const rows = await prisma.generalLedgerEntry.findMany({ where, include: { account: true }, orderBy: { postingDate: 'desc' } });
    return success(res, { rows, totalTaxDebit: rows.reduce((s, r: any) => s + Number(r.debitBase), 0), totalTaxCredit: rows.reduce((s, r: any) => s + Number(r.creditBase), 0) });
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createPeriodClosingVoucher = async (req: Request, res: Response) => {
  try {
    const { fiscalYearId, retainedEarningsAccountId, postingDate, remarks } = req.body;
    if (!fiscalYearId || !retainedEarningsAccountId) return error(res, 'Fiscal year and retained earnings account are required', 400);
    const year = await prisma.fiscalYear.findUnique({ where: { id: fiscalYearId } });
    if (!year) return error(res, 'Fiscal year not found', 404);
    if (year.isClosed) return error(res, `Fiscal year ${year.name} is already closed`, 400, undefined, 'FISCAL_YEAR_CLOSED');
    const reAccount = await prisma.account.findUnique({ where: { id: retainedEarningsAccountId } });
    if (!reAccount || reAccount.type !== 'EQUITY' || reAccount.isGroup) return error(res, 'Retained earnings must be an equity (non-group) account', 400, undefined, 'RETAINED_EARNINGS_INVALID');
    // The closing entry belongs to the year being closed: default to its last day.
    const closingDate = postingDate ? new Date(postingDate) : year.endDate;
    if (Number.isNaN(closingDate.getTime())) return error(res, 'Posting date is not a valid date', 400);
    const closingDay = calendarDayStart(businessDay(closingDate));
    if (closingDay < year.startDate || closingDay > year.endDate) return error(res, `The closing date must fall within ${year.name}`, 400, undefined, 'CLOSING_DATE_OUTSIDE_YEAR');
    const count = await prisma.periodClosingVoucher.count();
    const voucher = await prisma.periodClosingVoucher.create({ data: { closingNo: `PCV-${String(count + 1).padStart(5, '0')}`, fiscalYearId, retainedEarningsAccountId, postingDate: closingDate, remarks } });
    return success(res, voucher, 'Period closing voucher created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const submitPeriodClosingVoucher = async (req: Request, res: Response) => {
  try {
    const voucher = await prisma.$transaction(async (tx) => {
      await withRowLock(tx, 'PeriodClosingVoucher', req.params.id);
      const existing = await tx.periodClosingVoucher.findUnique({ where: { id: req.params.id } });
      if (!existing) throw new Error('Closing voucher not found');
      if (existing.status !== 'DRAFT') throw new Error('Only draft closing vouchers can be submitted');
      // Close every income and expense account's balance for the year into retained earnings.
      // Per account: a credit balance (income) is debited, a debit balance (expense) is credited.
      // The difference is the year's result: profit is credited to retained earnings, loss debited.
      const entries = await tx.generalLedgerEntry.findMany({ where: { fiscalYearId: existing.fiscalYearId, isCancelled: false, voucherType: { not: 'PERIOD_CLOSING' }, account: { type: { in: ['REVENUE', 'EXPENSE'] } } }, select: { accountId: true, debitBase: true, creditBase: true } });
      const balances = new Map<string, Prisma.Decimal>();
      for (const row of entries) balances.set(row.accountId, (balances.get(row.accountId) || new Prisma.Decimal(0)).plus(row.debitBase).minus(row.creditBase));
      const lines: any[] = [];
      for (const [accountId, net] of balances) {
        if (net.abs().lt(0.005)) continue;
        lines.push({ accountId, debit: net.lt(0) ? net.abs() : 0, credit: net.gt(0) ? net : 0, remarks: 'Year-end close' });
      }
      const closingDebits = lines.reduce((sum: Prisma.Decimal, l: any) => sum.plus(l.debit || 0), new Prisma.Decimal(0));
      const closingCredits = lines.reduce((sum: Prisma.Decimal, l: any) => sum.plus(l.credit || 0), new Prisma.Decimal(0));
      const profit = closingDebits.minus(closingCredits); // income closed (debits) minus expenses closed (credits)
      if (!profit.eq(0)) lines.push({ accountId: existing.retainedEarningsAccountId, debit: profit.lt(0) ? profit.abs() : 0, credit: profit.gt(0) ? profit : 0, remarks: profit.gt(0) ? 'Profit for the year to retained earnings' : 'Loss for the year to retained earnings' });
      if (lines.length) await postToLedger(tx, { voucherType: 'PERIOD_CLOSING', voucherId: existing.id, voucherNo: existing.closingNo, postingDate: existing.postingDate, lines });
      await tx.fiscalYear.update({ where: { id: existing.fiscalYearId }, data: { isClosed: true } });
      return tx.periodClosingVoucher.update({ where: { id: existing.id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
    });
    return success(res, voucher, 'Period closing voucher submitted');
  } catch (err: any) {
    if (err.message) return error(res, err.message, err.message.includes('not found') ? 404 : 400);
    return handlePrismaError(res, err);
  }
};

export const getJournalTemplates = async (_req: Request, res: Response) => {
  try {
    const templates = await prisma.journalEntryTemplate.findMany({ include: { lines: true, recurringEntries: true }, orderBy: { createdAt: 'desc' } });
    return success(res, templates);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createJournalTemplate = async (req: Request, res: Response) => {
  try {
    const { name, lines = [] } = req.body;
    if (!name || !lines.length) return error(res, 'name and lines are required', 400);
    const template = await prisma.journalEntryTemplate.create({ data: { name, description: req.body.description, lines: { create: lines } }, include: { lines: true } });
    return success(res, template, 'Journal template created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createRecurringJournal = async (req: Request, res: Response) => {
  try {
    const { templateId, frequency, nextRunDate } = req.body;
    if (!templateId || !frequency || !nextRunDate) return error(res, 'templateId, frequency and nextRunDate are required', 400);
    const recurring = await prisma.recurringJournalEntry.create({ data: { templateId, frequency, nextRunDate: new Date(nextRunDate), endDate: req.body.endDate ? new Date(req.body.endDate) : undefined } });
    return success(res, recurring, 'Recurring journal created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const getFixedAssets = async (_req: Request, res: Response) => {
  try {
    const assets = await prisma.fixedAsset.findMany({ include: { account: true }, orderBy: { createdAt: 'desc' } });
    return success(res, assets);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const createFixedAsset = async (req: Request, res: Response) => {
  try {
    const { assetNo, name, accountId, acquisitionDate, cost, usefulLifeMonths } = req.body;
    if (!assetNo || !name || !accountId || !acquisitionDate || !cost || !usefulLifeMonths) return error(res, 'assetNo, name, accountId, acquisitionDate, cost and usefulLifeMonths are required', 400);
    const asset = await prisma.fixedAsset.create({ data: { ...req.body, acquisitionDate: new Date(acquisitionDate), cost, salvageValue: req.body.salvageValue || 0 } });
    return success(res, asset, 'Fixed asset created', 201);
  } catch (err: any) {
    return handlePrismaError(res, err);
  }
};

export const postAssetDepreciation = async (req: Request, res: Response) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const asset = await tx.fixedAsset.findUnique({ where: { id: req.params.id } });
      if (!asset) throw new Error('Fixed asset not found');
      const accumulated = asset.accumulatedDepreciationAccountId ? await tx.account.findUnique({ where: { id: asset.accumulatedDepreciationAccountId } }) : await tx.account.findFirst({ where: { code: '1210' } });
      const expense = asset.depreciationExpenseAccountId ? await tx.account.findUnique({ where: { id: asset.depreciationExpenseAccountId } }) : await tx.account.findFirst({ where: { code: '5200' } });
      const acc = accumulated || await tx.account.create({ data: { code: '1210', name: 'Accumulated Depreciation', type: 'ASSET', rootType: 'ASSET' } });
      const dep = expense || await tx.account.create({ data: { code: '5200', name: 'Depreciation Expense', type: 'EXPENSE', rootType: 'EXPENSE' } });
      // Straight line: (cost - salvage) / useful life, once per month, never beyond the depreciable amount.
      if (asset.status !== 'ACTIVE') throw new Error(`Asset ${asset.assetNo} is ${asset.status.toLowerCase().replace('_', ' ')}; no further depreciation can be posted`);
      if (!asset.usefulLifeMonths || asset.usefulLifeMonths <= 0) throw new Error('Useful life must be at least one month');
      const postingDate = req.body.postingDate ? new Date(req.body.postingDate) : new Date();
      if (Number.isNaN(postingDate.getTime())) throw new Error('Posting date is not a valid date');
      const month = businessDay(postingDate).slice(0, 7);
      if (month < businessDay(asset.acquisitionDate).slice(0, 7)) throw new Error(`Depreciation can't be posted before the asset was acquired (${businessDay(asset.acquisitionDate)})`);
      const posted = await tx.generalLedgerEntry.findMany({ where: { voucherType: 'ASSET_DEPRECIATION', voucherId: asset.id, accountId: acc.id, isCancelled: false }, select: { postingDate: true, creditBase: true, debitBase: true } });
      if (posted.some((row: any) => businessDay(row.postingDate).slice(0, 7) === month)) throw new Error(`Depreciation for ${month} is already posted for asset ${asset.assetNo}`);
      const depreciable = new Prisma.Decimal(asset.cost).minus(asset.salvageValue);
      const accumulatedSoFar = posted.reduce((sum: Prisma.Decimal, row: any) => sum.plus(row.creditBase).minus(row.debitBase), new Prisma.Decimal(0));
      const remaining = depreciable.minus(accumulatedSoFar);
      if (remaining.lte(0.005)) {
        await tx.fixedAsset.update({ where: { id: asset.id }, data: { status: 'FULLY_DEPRECIATED' } });
        throw new Error(`Asset ${asset.assetNo} is already fully depreciated`);
      }
      const monthly = depreciable.div(asset.usefulLifeMonths).toDecimalPlaces(2);
      const amount = Prisma.Decimal.min(monthly, remaining).toDecimalPlaces(2);
      await postToLedger(tx, { voucherType: 'ASSET_DEPRECIATION', voucherId: asset.id, voucherNo: asset.assetNo, postingDate, lines: [{ accountId: dep.id, debit: amount, credit: 0, remarks: `Depreciation ${asset.assetNo} ${month}` }, { accountId: acc.id, debit: 0, credit: amount, remarks: `Accumulated depreciation ${asset.assetNo} ${month}` }] });
      if (remaining.minus(amount).lte(0.005)) await tx.fixedAsset.update({ where: { id: asset.id }, data: { status: 'FULLY_DEPRECIATED' } });
      return { ...asset, depreciationPosted: amount, month, accumulatedDepreciation: accumulatedSoFar.plus(amount), remainingDepreciableAmount: remaining.minus(amount) };
    });
    return success(res, result, 'Depreciation posted');
  } catch (err: any) {
    if (err.message) return error(res, err.message, err.message.includes('not found') ? 404 : 400);
    return handlePrismaError(res, err);
  }
};
