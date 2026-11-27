import { Prisma } from '@prisma/client';
import { ensureLedgerAccount, postToLedger, reverseLedgerForVoucher } from './ledger.service';

// Payroll in the general ledger.
//   Submit:  Dr 5300 Salaries & Wages (gross)  /  Cr Salaries Payable (net)  +  Cr Payroll Deductions Payable (gross - net)
//   Paid:    Dr Salaries Payable (net)    /  Cr Bank / Cash (net)
//   Cancel (submitted, unpaid): the submit entry is reversed.
// Deductions (PF, ESI, TDS, ...) stay in Payroll Deductions Payable until they are paid to the
// authorities with a journal entry.

type PayrollEntryLike = { id: string; payrollNo: string; postingDate: Date; totalGross: Prisma.Decimal.Value; totalNet: Prisma.Decimal.Value };

const D = Prisma.Decimal;

export async function postPayrollAccrual(tx: any, entry: PayrollEntryLike) {
  const gross = new D(entry.totalGross || 0);
  const net = new D(entry.totalNet || 0);
  if (gross.lte(0)) return;
  if (net.lt(0) || net.gt(gross)) throw new Error(`Payroll ${entry.payrollNo} has a net pay outside 0 to gross pay; check the salary slips before submitting`);
  const deductions = gross.minus(net);
  // 5300, not 5200: 5200 is the default Depreciation Expense account.
  const expense = await ensureLedgerAccount(tx, '5300', 'Salaries & Wages', 'EXPENSE');
  const payable = await ensureLedgerAccount(tx, '2200', 'Salaries Payable', 'LIABILITY');
  const lines: any[] = [
    { accountId: expense.id, debit: gross, credit: 0, remarks: `${entry.payrollNo} gross salaries` },
    { accountId: payable.id, debit: 0, credit: net, remarks: `${entry.payrollNo} net salaries payable` },
  ];
  if (deductions.gt(0)) {
    const deductionsPayable = await ensureLedgerAccount(tx, '2210', 'Payroll Deductions Payable', 'LIABILITY');
    lines.push({ accountId: deductionsPayable.id, debit: 0, credit: deductions, remarks: `${entry.payrollNo} deductions (PF, ESI, TDS, ...)` });
  }
  await postToLedger(tx, { voucherType: 'PAYROLL_ENTRY', voucherId: entry.id, voucherNo: entry.payrollNo, postingDate: entry.postingDate, lines });
}

export async function postPayrollPayment(tx: any, entry: PayrollEntryLike, paidOn = new Date()) {
  const net = new D(entry.totalNet || 0);
  if (net.lte(0)) return;
  const payable = await ensureLedgerAccount(tx, '2200', 'Salaries Payable', 'LIABILITY');
  const bank = await ensureLedgerAccount(tx, '1000', 'Bank / Cash', 'ASSET', { isDefaultBank: true });
  await postToLedger(tx, {
    voucherType: 'PAYROLL_PAYMENT',
    voucherId: entry.id,
    voucherNo: entry.payrollNo,
    postingDate: paidOn,
    lines: [
      { accountId: payable.id, debit: net, credit: 0, remarks: `${entry.payrollNo} salaries paid` },
      { accountId: bank.id, debit: 0, credit: net, remarks: `${entry.payrollNo} salary payment` },
    ],
  });
}

export async function reversePayrollAccrual(tx: any, entry: PayrollEntryLike) {
  await reverseLedgerForVoucher(tx, 'PAYROLL_ENTRY', entry.id, new Date());
}
