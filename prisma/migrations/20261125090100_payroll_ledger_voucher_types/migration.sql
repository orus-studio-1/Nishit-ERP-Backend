-- Payroll now posts to the general ledger: accrual when a payroll entry is submitted, and
-- settlement when it is marked paid.
ALTER TYPE "LedgerVoucherType" ADD VALUE IF NOT EXISTS 'PAYROLL_ENTRY';
ALTER TYPE "LedgerVoucherType" ADD VALUE IF NOT EXISTS 'PAYROLL_PAYMENT';
