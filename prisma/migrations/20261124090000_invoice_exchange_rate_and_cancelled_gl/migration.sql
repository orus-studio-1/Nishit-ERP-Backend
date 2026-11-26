-- 1. Sales invoices get an exchange rate (rupees per unit of the invoice currency), so a USD
--    invoice is booked in the ledger at its rupee value. Existing invoices keep 1.
ALTER TABLE "SalesInvoice" ADD COLUMN IF NOT EXISTS "exchangeRate" DECIMAL(18,6) NOT NULL DEFAULT 1;

-- 2. Repair cancelled vouchers. Cancelling a voucher posted reversal lines and flagged only the
--    original lines as cancelled; reports and balances skip cancelled lines, so the reversal was
--    left behind as a negative copy of the voucher. Flag those reversal lines as cancelled too, so
--    each cancelled voucher nets to zero. Idempotent.
UPDATE "GeneralLedgerEntry" r
SET "isCancelled" = true
WHERE r."voucherType" = 'CANCELLATION'
  AND r."isReversal" = true
  AND r."isCancelled" = false
  AND EXISTS (
    SELECT 1 FROM "GeneralLedgerEntry" o
    WHERE o."voucherId" = r."voucherId" AND o."voucherType" <> 'CANCELLATION' AND o."isCancelled" = true
  );

-- 3. Recompute every account's stored balance from the ledger lines that still count.
UPDATE "Account" a
SET "balance" = COALESCE((
  SELECT SUM(g."debitBase") - SUM(g."creditBase")
  FROM "GeneralLedgerEntry" g
  WHERE g."accountId" = a."id" AND g."isCancelled" = false
), 0);

-- 4. A cancelled invoice is no longer owed: clear the outstanding amount it kept, which made it
--    count towards customer balances and the "outstanding" invoice list.
UPDATE "SalesInvoice" SET "outstandingAmount" = 0 WHERE "status" = 'CANCELLED' AND "outstandingAmount" <> 0;
