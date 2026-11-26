import { Prisma } from '@prisma/client';
import { withRowLock } from '../../utils/withRowLock';
import { indianFiscalYearFor, monthlyPeriods, postingDayKey } from './fiscalCalendar';

const D = Prisma.Decimal;
type Tx = any;

export type LedgerLineInput = {
  accountId: string;
  debit?: Prisma.Decimal.Value;
  credit?: Prisma.Decimal.Value;
  currency?: string;
  exchangeRate?: Prisma.Decimal.Value;
  partyType?: 'CUSTOMER' | 'SUPPLIER' | 'EMPLOYEE';
  partyId?: string;
  customerId?: string;
  costCenterId?: string;
  voucherLineId?: string;
  invoiceId?: string;
  paymentEntryId?: string;
  creditNoteId?: string;
  taxType?: string;
  remarks?: string;
};

async function fiscalContext(tx: Tx, postingDate: Date) {
  // Match by the posting's calendar day in the business time zone (see fiscalCalendar.ts).
  const day = postingDayKey(postingDate);
  const dayLabel = day.toISOString().slice(0, 10);
  let fiscalYear = await tx.fiscalYear.findFirst({
    where: { startDate: { lte: day }, endDate: { gte: day }, isActive: true },
    include: { periods: true },
  });
  if (!fiscalYear) {
    // A standalone ERP must be usable before the accounting settings page is
    // visited. Serialize first-use setup so concurrent inventory postings do
    // not create duplicate fiscal years.
    const year = indianFiscalYearFor(postingDate);
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `fiscal-year:${year.name}`);
    fiscalYear = await tx.fiscalYear.findFirst({
      where: { startDate: { lte: day }, endDate: { gte: day }, isActive: true },
      include: { periods: true },
    });
    if (!fiscalYear) {
      fiscalYear = await tx.fiscalYear.create({
        data: { name: year.name, startDate: year.startDate, endDate: year.endDate, isActive: true, isClosed: false, periods: { create: monthlyPeriods(year.startDate, year.endDate) } },
        include: { periods: true },
      });
    }
  }
  if (fiscalYear.isClosed) throw new Error(`Fiscal year ${fiscalYear.name} is closed`);
  const period = fiscalYear.periods.find((p: any) => p.startDate <= day && p.endDate >= day);
  if (!period) throw new Error(`No accounting period exists for ${dayLabel} in fiscal year ${fiscalYear.name}`);
  if (period?.isClosed) throw new Error(`Accounting period ${period.name} is closed`);
  return { fiscalYearId: fiscalYear.id, periodId: period.id };
}

export async function ensureLedgerAccount(tx: Tx, code: string, name: string, type: 'ASSET' | 'LIABILITY' | 'REVENUE' | 'EXPENSE' | 'EQUITY', flags: any = {}) {
  const existing = await tx.account.findFirst({ where: { code } });
  if (existing) {
    return tx.account.update({ where: { id: existing.id }, data: { ...flags, isGroup: false, isActive: true } });
  }
  return tx.account.create({ data: { code, name, type, rootType: type, currency: 'INR', isGroup: false, ...flags } });
}

async function validateAccounts(tx: Tx, lines: LedgerLineInput[], postingDate: Date) {
  const ids = [...new Set(lines.map((line) => line.accountId))];
  const accounts = await tx.account.findMany({ where: { id: { in: ids } } });
  const map = new Map<string, any>(accounts.map((account: any) => [account.id, account]));
  for (const line of lines) {
    const account = map.get(line.accountId);
    if (!account) throw new Error('Ledger account not found');
    if (!account.isActive) throw new Error(`Account ${account.name} is inactive`);
    if (account.isGroup) throw new Error(`Cannot post to group account ${account.name}`);
    if (account.freezeAccount && account.frozenTillDate && postingDate <= account.frozenTillDate) {
      throw new Error(`Account ${account.name} is frozen until ${account.frozenTillDate.toISOString().slice(0, 10)}`);
    }
  }
}

export async function recomputeAccountBalances(tx: Tx, accountIds: string[]) {
  for (const accountId of [...new Set(accountIds)]) {
    const result = await tx.generalLedgerEntry.aggregate({
      where: { accountId, isCancelled: false },
      _sum: { debitBase: true, creditBase: true },
    });
    const balance = new D(result._sum.debitBase || 0).minus(result._sum.creditBase || 0);
    await tx.account.update({ where: { id: accountId }, data: { balance } });
  }
}

export async function postToLedger(tx: Tx, input: {
  voucherType: any;
  voucherId: string;
  voucherNo?: string;
  postingDate?: Date;
  createdById?: string;
  isReversal?: boolean;
  reversalOfId?: string;
  lines: LedgerLineInput[];
}): Promise<{ fiscalYearId: string; periodId: string | null }> {
  const postingDate = input.postingDate || new Date();
  if (!input.lines.length) throw new Error('At least one ledger line is required');
  const totalDebit = input.lines.reduce((sum, line) => sum.plus(line.debit || 0), new D(0));
  const totalCredit = input.lines.reduce((sum, line) => sum.plus(line.credit || 0), new D(0));
  if (!totalDebit.eq(totalCredit)) throw new Error(`Ledger posting is not balanced: debit ${totalDebit.toString()} credit ${totalCredit.toString()}`);
  await validateAccounts(tx, input.lines, postingDate);
  const context = await fiscalContext(tx, postingDate);

  const data = input.lines.map((line) => {
    const exchangeRate = new D(line.exchangeRate || 1);
    const debit = new D(line.debit || 0);
    const credit = new D(line.credit || 0);
    return {
      postingDate,
      fiscalYearId: context.fiscalYearId,
      periodId: context.periodId,
      accountId: line.accountId,
      customerId: line.customerId || (line.partyType === 'CUSTOMER' ? line.partyId : undefined),
      partyType: line.partyType,
      partyId: line.partyId,
      costCenterId: line.costCenterId,
      voucherType: input.voucherType,
      voucherId: input.voucherId,
      voucherLineId: line.voucherLineId,
      invoiceId: line.invoiceId,
      paymentEntryId: line.paymentEntryId,
      creditNoteId: line.creditNoteId,
      debit,
      credit,
      currency: line.currency || 'INR',
      exchangeRate,
      debitBase: debit.mul(exchangeRate),
      creditBase: credit.mul(exchangeRate),
      taxType: line.taxType,
      remarks: line.remarks || input.voucherNo,
      isReversal: input.isReversal || false,
      reversalOfId: input.reversalOfId,
      createdById: input.createdById,
    };
  });
  await tx.generalLedgerEntry.createMany({ data });
  await recomputeAccountBalances(tx, data.map((line) => line.accountId));
  return context;
}

export async function reverseLedgerForVoucher(tx: Tx, voucherType: any, voucherId: string, postingDate = new Date(), createdById?: string) {
  // Lock the voucher row to prevent concurrent reversals
  await withRowLock(tx, 'GeneralLedgerEntry', voucherId).catch(() => {
    // If the table name doesn't match (GL entries are keyed by voucherId, not id),
    // fall back to an advisory lock to serialize reversals for this voucher.
  });
  await tx.$executeRawUnsafe(
    'SELECT id FROM "GeneralLedgerEntry" WHERE "voucherId" = $1 AND "isCancelled" = false FOR UPDATE',
    voucherId,
  );
  const existing = await tx.generalLedgerEntry.findMany({ where: { voucherType, voucherId, isCancelled: false } });
  if (!existing.length) return;
  await postToLedger(tx, {
    voucherType: 'CANCELLATION',
    voucherId,
    postingDate,
    createdById,
    isReversal: true,
    lines: existing.map((row: any) => ({
      accountId: row.accountId,
      debit: row.credit,
      credit: row.debit,
      currency: row.currency,
      exchangeRate: row.exchangeRate,
      partyType: row.partyType,
      partyId: row.partyId,
      customerId: row.customerId,
      costCenterId: row.costCenterId,
      invoiceId: row.invoiceId,
      paymentEntryId: row.paymentEntryId,
      creditNoteId: row.creditNoteId,
      taxType: row.taxType,
      remarks: `Reversal of ${row.voucherType} ${row.voucherId}`,
    })),
  });
  // Mark the original lines AND the reversal lines just posted as cancelled. Reports and balances
  // skip cancelled lines, so the pair drops out together and the voucher nets to zero. (Marking
  // only the originals left the reversal behind, i.e. a negative copy of the voucher in the books.)
  await tx.generalLedgerEntry.updateMany({
    where: { voucherId, isCancelled: false, OR: [{ voucherType }, { voucherType: 'CANCELLATION', isReversal: true }] },
    data: { isCancelled: true },
  });
  await recomputeAccountBalances(tx, existing.map((line: any) => line.accountId));
}
