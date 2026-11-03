import * as XLSX from "xlsx";

export type UploadRowInput = {
  sku?: unknown;
  productCode?: unknown;
  quantity?: unknown;
  qty?: unknown;
  warehouse?: unknown;
  warehouseCode?: unknown;
  unit?: unknown;
  unitOfMeasure?: unknown;
};

export type ParsedUploadRow = {
  row: number;
  /** Product code (upper-cased) — or the item name when the sheet has no code column. */
  sku: string;
  /** Item / product name from the sheet, used as a fallback match. */
  name?: string;
  quantity: number;
  warehouseCode?: string;
  unit?: string;
};

export type UploadRowError = { row: number; sku?: string; error: string };

const VALID_UNITS = new Set(["nos", "kg", "gm", "ml", "ltr", "lit", "case", "box", "bag", "pkt"]);

const UNIT_ALIASES: Record<string, string> = {
  no: "nos",
  "no.": "nos",
  "nos.": "nos",
  pcs: "nos",
  pc: "nos",
  piece: "nos",
  pieces: "nos",
  unit: "nos",
  units: "nos",
  bottle: "nos",
  bottles: "nos",
  kgs: "kg",
  kilo: "kg",
  g: "gm",
  gms: "gm",
  gram: "gm",
  grams: "gm",
  l: "ltr",
  lit: "ltr",
  ltrs: "ltr",
  litre: "ltr",
  litres: "ltr",
  liter: "ltr",
  liters: "ltr",
  cases: "case",
  boxes: "box",
  bags: "bag",
  pkts: "pkt",
  packet: "pkt",
  packets: "pkt",
};

const CODE_KEYS = ["sku", "productcode", "code", "skucode", "itemcode", "partno", "stockcode"];
const NAME_KEYS = ["productname", "itemname", "name", "product", "item", "particulars", "stockitem", "description"];
const QTY_KEYS = [
  "quantity",
  "qty",
  "stock",
  "onhand",
  "closingstock",
  "closingquantity",
  "closingqty",
  "closingbalance",
  "balance",
  "availableqty",
  "currentstock",
];
const WAREHOUSE_KEYS = ["warehouse", "warehousecode", "godown", "location"];
const UNIT_KEYS = ["unit", "uom", "unitofmeasure", "units"];

/** "Closing Quantity" / "closing_qty" / "Qty." → "closingquantity" / "closingqty" / "qty" */
function normalizeHeader(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function cell(row: Record<string, unknown>, keys: string[]): unknown {
  const map = new Map(Object.keys(row).map((k) => [normalizeHeader(k), row[k]]));
  for (const key of keys) {
    const value = map.get(key);
    if (value !== undefined && String(value).trim() !== "") return value;
  }
  return undefined;
}

export function normalizeUnit(raw: string): string {
  const unit = raw.trim().toLowerCase();
  return UNIT_ALIASES[unit] ?? unit;
}

/** Accepts 12, "1,250", "510 Nos", "12.5 KG" → number + optional unit. */
function parseQuantity(raw: unknown): { quantity: number; unit?: string } {
  if (typeof raw === "number") return { quantity: raw };
  const text = String(raw ?? "").replace(/,/g, "").trim();
  const match = text.match(/^(-?\d+(?:\.\d+)?)\s*([a-zA-Z.]+)?$/);
  if (!match) return { quantity: Number.NaN };
  return { quantity: Number(match[1]), unit: match[2] ? normalizeUnit(match[2]) : undefined };
}

const SUMMARY_ROW = /^(grand\s*)?total\b/i;

export function normalizeUploadRow(raw: UploadRowInput, rowNumber: number): ParsedUploadRow | UploadRowError | null {
  const row = raw as Record<string, unknown>;
  const code = String(cell(row, CODE_KEYS) ?? raw.sku ?? raw.productCode ?? "").trim();
  const name = String(cell(row, NAME_KEYS) ?? "").trim();
  const qtyRaw = cell(row, QTY_KEYS) ?? raw.quantity ?? raw.qty;
  const warehouse = String(cell(row, WAREHOUSE_KEYS) ?? raw.warehouse ?? raw.warehouseCode ?? "").trim();
  const unitCell = String(cell(row, UNIT_KEYS) ?? raw.unit ?? raw.unitOfMeasure ?? "").trim();

  // Blank lines, section headings and "Grand Total" rows are skipped, not failed.
  const qtyEmpty = qtyRaw === undefined || String(qtyRaw).trim() === "";
  if (!code && !name) return qtyEmpty ? null : { row: rowNumber, error: "SKU / product code is required" };
  if (!code && qtyEmpty) return null;
  if (SUMMARY_ROW.test(code || name)) return null;

  const sku = (code || name).toUpperCase();
  const { quantity, unit: qtyUnit } = parseQuantity(qtyRaw);
  if (!Number.isFinite(quantity)) return { row: rowNumber, sku, error: "Quantity must be numeric" };
  if (quantity < 0) return { row: rowNumber, sku, error: "Quantity cannot be negative" };

  const unit = unitCell ? normalizeUnit(unitCell) : qtyUnit;
  if (unit && !VALID_UNITS.has(unit)) {
    return { row: rowNumber, sku, error: `Invalid unit of measure: ${unit}` };
  }
  return {
    row: rowNumber,
    sku,
    name: name || undefined,
    quantity,
    warehouseCode: warehouse || undefined,
    unit: unit || undefined,
  };
}

function isHeaderRow(cells: unknown[]): boolean {
  const keys = cells.map((c) => normalizeHeader(String(c ?? "")));
  const hasId = keys.some((k) => CODE_KEYS.includes(k) || NAME_KEYS.includes(k));
  const hasQty = keys.some((k) => QTY_KEYS.includes(k));
  return hasId && hasQty;
}

export function parseSpreadsheet(buffer: Buffer, _fileName: string): Record<string, unknown>[] {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return [];
  const sheet = workbook.Sheets[sheetName];
  // Tally / Excel exports often have company-name and period rows above the real header.
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "", blankrows: false });
  const headerIndex = grid.slice(0, 20).findIndex(isHeaderRow);
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: "",
    range: headerIndex > 0 ? headerIndex : undefined,
  });
}

export function parseCsvText(text: string): Record<string, unknown>[] {
  return parseSpreadsheet(Buffer.from(text, "utf8"), "upload.csv");
}

export function partitionUploadRows(rawRows: Record<string, unknown>[]): {
  valid: ParsedUploadRow[];
  errors: UploadRowError[];
} {
  const valid: ParsedUploadRow[] = [];
  const errors: UploadRowError[] = [];
  rawRows.forEach((raw, index) => {
    // SheetJS tags each parsed row with its 0-based sheet row; fall back to header-on-row-1.
    const sheetRow = (raw as { __rowNum__?: number }).__rowNum__;
    const result = normalizeUploadRow(raw, sheetRow != null ? sheetRow + 1 : index + 2);
    if (!result) return;
    if ("error" in result) errors.push(result);
    else valid.push(result);
  });
  return { valid, errors };
}
