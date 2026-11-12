/**
 * Dealer-wise account statement (ledger).
 * Debit = what the dealer owes us (invoices, approved debit notes).
 * Credit = what reduces it (payments, approved credit notes).
 */

export type LedgerKind = "INVOICE" | "PAYMENT" | "CREDIT_NOTE" | "DEBIT_NOTE";

export type LedgerSource = {
  kind: LedgerKind;
  date: Date;
  reference: string;
  description?: string;
  amount: number;
  /** Invoice id, so the UI can open the invoice. */
  invoiceId?: string;
};

export type LedgerEntry = LedgerSource & {
  debit: number;
  credit: number;
  balance: number;
};

export type DealerStatement = {
  openingBalance: number;
  entries: LedgerEntry[];
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

const KIND_ORDER: Record<LedgerKind, number> = { INVOICE: 0, DEBIT_NOTE: 1, CREDIT_NOTE: 2, PAYMENT: 3 };

export function buildDealerStatement(
  sources: LedgerSource[],
  range: { from?: Date | null; to?: Date | null } = {}
): DealerStatement {
  const sorted = [...sources].sort(
    (a, b) => a.date.getTime() - b.date.getTime() || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
  );
  const signed = (s: LedgerSource) =>
    s.kind === "INVOICE" || s.kind === "DEBIT_NOTE" ? Number(s.amount) || 0 : -(Number(s.amount) || 0);

  let opening = 0;
  const inRange: LedgerSource[] = [];
  for (const s of sorted) {
    if (range.from && s.date < range.from) opening += signed(s);
    else if (!range.to || s.date <= range.to) inRange.push(s);
  }

  let balance = round2(opening);
  let totalDebit = 0;
  let totalCredit = 0;
  const entries = inRange.map((s) => {
    const value = signed(s);
    const debit = value > 0 ? round2(value) : 0;
    const credit = value < 0 ? round2(-value) : 0;
    totalDebit += debit;
    totalCredit += credit;
    balance = round2(balance + value);
    return { ...s, debit, credit, balance };
  });

  return {
    openingBalance: round2(opening),
    entries,
    totalDebit: round2(totalDebit),
    totalCredit: round2(totalCredit),
    closingBalance: balance,
  };
}
