import test from "node:test";
import assert from "node:assert/strict";
import { buildDealerStatement, LedgerSource } from "./dealer-statement";

const d = (s: string) => new Date(`${s}T10:00:00+05:30`);

const sources: LedgerSource[] = [
  { kind: "PAYMENT", date: d("2026-04-10"), reference: "NEFT-1", amount: 4000 },
  { kind: "INVOICE", date: d("2026-04-01"), reference: "DI/1/26-27", amount: 10000 },
  { kind: "CREDIT_NOTE", date: d("2026-05-02"), reference: "CN-1", amount: 500 },
  { kind: "DEBIT_NOTE", date: d("2026-05-03"), reference: "DN-1", amount: 250.5 },
  { kind: "INVOICE", date: d("2026-05-01"), reference: "DI/2/26-27", amount: 2000 },
];

test("running balance: debits add, credits subtract, sorted by date", () => {
  const s = buildDealerStatement(sources);
  assert.deepEqual(
    s.entries.map((e) => [e.reference, e.balance]),
    [
      ["DI/1/26-27", 10000],
      ["NEFT-1", 6000],
      ["DI/2/26-27", 8000],
      ["CN-1", 7500],
      ["DN-1", 7750.5],
    ]
  );
  assert.equal(s.openingBalance, 0);
  assert.equal(s.totalDebit, 12250.5);
  assert.equal(s.totalCredit, 4500);
  assert.equal(s.closingBalance, 7750.5);
});

test("entries before the range roll into the opening balance", () => {
  const s = buildDealerStatement(sources, { from: d("2026-05-01"), to: d("2026-05-02") });
  assert.equal(s.openingBalance, 6000);
  assert.deepEqual(s.entries.map((e) => e.reference), ["DI/2/26-27", "CN-1"]);
  assert.equal(s.closingBalance, 7500);
});

test("same-day invoice is listed before its payment", () => {
  const s = buildDealerStatement([
    { kind: "PAYMENT", date: d("2026-06-01"), reference: "P", amount: 100 },
    { kind: "INVOICE", date: d("2026-06-01"), reference: "I", amount: 100 },
  ]);
  assert.deepEqual(s.entries.map((e) => e.reference), ["I", "P"]);
  assert.equal(s.closingBalance, 0);
});
