import { Router } from "express";
import { getDb, Invoice, Order, Zone } from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";
import * as XLSX from "xlsx";
import { sendEmail, getManagementReportEmails, type EmailAttachment } from "../../lib/email";

const router = Router();

router.use(requireAuth);

function monthRange(date = new Date()) {
  const from = new Date(date.getFullYear(), date.getMonth(), 1);
  const to = new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999);
  return { from, to };
}

router.get("/sales", requireRole("MANAGEMENT_ADMIN"), async (req, res) => {
  try {
    const monthParam = req.query.month as string | undefined;
    const month = monthParam ? new Date(monthParam) : new Date();
    const { from, to } = monthRange(month);

    const db = await getDb();
    const zonesCol = db.collection<Zone>("zones");
    const ordersCol = db.collection<Order>("orders");

    const zones = await zonesCol.find({}).toArray();
    const orders = await ordersCol
      .find({
        orderDate: { $gte: from, $lte: to },
        status: { $nin: ["DRAFT", "CANCELLED"] },
      })
      .toArray();

    if (zones.length === 0) {
      const totalRevenue = orders.reduce((s, o) => s + o.totalAmount, 0);
      return res.json([
        {
          zoneId: "all",
          zone: "All Zones",
          orders: orders.length,
          revenue: totalRevenue,
          dealers: new Set(orders.map((o) => o.dealerId.toString())).size,
        },
      ]);
    }

    const zoneStats = zones.map((zone) => ({
      zoneId: zone._id?.toString(),
      zone: zone.name,
      orders: 0,
      revenue: 0,
      dealers: 0,
    }));

    const dealerZoneMap = new Map<string, string>();
    for (const order of orders) {
      const zoneName = order.dealerCity || "Unassigned";
      let stat = zoneStats.find((z) => z.zone === zoneName);
      if (!stat) {
        stat = { zoneId: zoneName, zone: zoneName, orders: 0, revenue: 0, dealers: 0 };
        zoneStats.push(stat);
      }
      stat.orders += 1;
      stat.revenue += order.totalAmount;
      dealerZoneMap.set(order.dealerId.toString(), zoneName);
    }

    for (const stat of zoneStats) {
      stat.dealers = [...dealerZoneMap.entries()].filter(([, z]) => z === stat.zone).length;
    }

    return res.json(zoneStats);
  } catch (error) {
    console.error("Sales report error:", error);
    return res.status(500).json({ error: "Failed to generate report" });
  }
});

router.get("/aging", requireRole("MANAGEMENT_ADMIN"), async (_req, res) => {
  try {
    const db = await getDb();
    const invoicesCol = db.collection<Invoice>("invoices");
    const now = new Date();

    const invoices = await invoicesCol
      .find({
        balanceAmount: { $gt: 0 },
        status: { $nin: ["PAID", "CANCELLED"] },
      })
      .sort({ dueDate: 1 })
      .limit(500)
      .toArray();

    return res.json(
      invoices.map((inv) => {
        const daysOverdue = Math.max(
          0,
          Math.floor((now.getTime() - new Date(inv.dueDate).getTime()) / (1000 * 60 * 60 * 24))
        );
        let bucket = "Current";
        if (daysOverdue > 60) bucket = "60+ days";
        else if (daysOverdue > 30) bucket = "31-60 days";
        else if (daysOverdue > 0) bucket = "1-30 days";

        return {
          invoiceId: inv._id?.toString(),
          invoiceNumber: inv.invoiceNumber,
          dealer: inv.dealerName,
          zone: inv.dealerCity || "—",
          dueDate: inv.dueDate,
          balanceAmount: inv.balanceAmount,
          daysOverdue,
          bucket,
        };
      })
    );
  } catch (error) {
    console.error("Aging report error:", error);
    return res.status(500).json({ error: "Failed to generate report" });
  }
});

/** Top products & dealers performance from finalized invoices. */
router.get("/analytics", requireRole("MANAGEMENT_ADMIN", "ACCOUNT"), async (req, res) => {
  try {
    const monthParam = req.query.month as string | undefined;
    const month = monthParam ? new Date(monthParam) : new Date();
    const { from, to } = monthRange(month);
    const limit = Math.min(50, Math.max(5, parseInt(String(req.query.limit || "10"), 10) || 10));

    const db = await getDb();
    const invoicesCol = db.collection<Invoice>("invoices");

    const match = {
      invoiceDate: { $gte: from, $lte: to },
      status: { $nin: ["DRAFT", "CANCELLED"] },
    };

    const [topProducts, topDealers, totals] = await Promise.all([
      invoicesCol
        .aggregate([
          { $match: match },
          { $unwind: "$items" },
          {
            $group: {
              _id: {
                productId: "$items.productId",
                name: "$items.productName",
                code: "$items.productCode",
              },
              quantity: { $sum: "$items.quantity" },
              revenue: { $sum: "$items.totalAmount" },
              invoices: { $addToSet: "$_id" },
            },
          },
          {
            $project: {
              _id: 0,
              productId: { $toString: "$_id.productId" },
              productName: "$_id.name",
              productCode: "$_id.code",
              quantity: 1,
              revenue: 1,
              invoiceCount: { $size: "$invoices" },
            },
          },
          { $sort: { revenue: -1 } },
          { $limit: limit },
        ])
        .toArray(),
      invoicesCol
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: { dealerId: "$dealerId", name: "$dealerName", city: "$dealerCity" },
              revenue: { $sum: "$totalAmount" },
              invoices: { $sum: 1 },
              balance: { $sum: "$balanceAmount" },
            },
          },
          {
            $project: {
              _id: 0,
              dealerId: { $toString: "$_id.dealerId" },
              dealerName: "$_id.name",
              city: "$_id.city",
              revenue: 1,
              invoiceCount: "$invoices",
              outstanding: "$balance",
            },
          },
          { $sort: { revenue: -1 } },
          { $limit: limit },
        ])
        .toArray(),
      invoicesCol
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: null,
              revenue: { $sum: "$totalAmount" },
              invoices: { $sum: 1 },
              outstanding: { $sum: "$balanceAmount" },
            },
          },
        ])
        .toArray(),
    ]);

    return res.json({
      month: from.toISOString().slice(0, 7),
      summary: {
        revenue: totals[0]?.revenue ?? 0,
        invoices: totals[0]?.invoices ?? 0,
        outstanding: totals[0]?.outstanding ?? 0,
      },
      topProducts,
      topDealers,
    });
  } catch (error) {
    console.error("Analytics report error:", error);
    return res.status(500).json({ error: "Failed to generate analytics" });
  }
});

router.get("/monthly", requireRole("MANAGEMENT_ADMIN"), async (_req, res) => {
  try {
    const html = await buildMonthlyReportHtml();
    return res.json({ previewHtml: html });
  } catch (error) {
    console.error("Monthly report preview error:", error);
    return res.status(500).json({ error: "Failed to build preview" });
  }
});

const REPORT_TYPES = ["monthly", "sales", "aging", "products", "dealers"] as const;
type ReportType = (typeof REPORT_TYPES)[number];

function isReportType(value: string): value is ReportType {
  return (REPORT_TYPES as readonly string[]).includes(value);
}

function inr(amount: number): string {
  return `₹${Number(amount || 0).toLocaleString("en-IN")}`;
}

function explainSendError(message: string): string {
  if (/timeout|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNECTION/i.test(message)) {
    return "The report was not sent. The server could not connect to the email service.";
  }
  return message || "The report was not sent.";
}

async function saveFounderEmail(email: string) {
  const db = await getDb();
  await db.collection("appSettings").updateOne(
    { key: "management_report_emails" },
    { $set: { key: "management_report_emails", value: email, updatedAt: new Date() } },
    { upsert: true }
  );
}

router.post("/send", requireRole("MANAGEMENT_ADMIN"), async (req, res) => {
  try {
    const report = String(req.body?.report || "");
    const to = String(req.body?.to || "").trim().toLowerCase();
    if (!isReportType(report)) {
      return res.status(400).json({ error: "Choose a report to send" });
    }
    if (!to.includes("@")) {
      return res.status(400).json({ error: "Enter the founder's email" });
    }

    await saveFounderEmail(to);
    const { subject, html, attachments } = await buildReportEmail(report);
    const result = await sendEmail({
      to,
      subject,
      html,
      attachments,
      emailType: `REPORT_${report.toUpperCase()}`,
      sentById: req.user!.id,
    });
    if (!result.ok) {
      return res.status(502).json({ error: explainSendError(result.error || "") });
    }
    return res.json({ sent: true, to, report, subject });
  } catch (error) {
    console.error("Send report error:", error);
    return res.status(500).json({ error: "Failed to send report" });
  }
});

router.post("/monthly", requireRole("MANAGEMENT_ADMIN"), async (req, res) => {
  try {
    const body = req.body ?? {};
    const recipients: string[] =
      body.recipients?.length > 0 ? body.recipients : await getManagementReportEmails();

    if (recipients.length === 0) {
      return res.status(400).json({ error: "Enter the founder's email" });
    }

    const { subject, html, attachments } = await buildReportEmail("monthly");
    const results = [];
    for (const to of recipients) {
      const result = await sendEmail({
        to,
        subject,
        html,
        attachments,
        emailType: "MONTHLY_REPORT",
        sentById: req.user!.id,
      });
      results.push({ to, ...result });
    }
    const failed = results.find((item) => item.ok === false);
    if (failed) {
      return res.status(502).json({ error: explainSendError(failed.error || ""), sent: results });
    }

    return res.json({ sent: results });
  } catch (error) {
    console.error("Monthly report error:", error);
    return res.status(500).json({ error: "Failed to send report" });
  }
});

type SheetRow = (string | number)[];

type ReportEmail = { subject: string; html: string; attachments: EmailAttachment[] };

/** One .xlsx with a sheet per section, so the founder gets the full data, not just the email summary. */
function workbookAttachment(fileBase: string, sheets: Array<{ name: string; rows: SheetRow[] }>): EmailAttachment {
  const book = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    ws["!cols"] = (sheet.rows[0] || []).map(() => ({ wch: 22 }));
    XLSX.utils.book_append_sheet(book, ws, sheet.name.slice(0, 31));
  }
  return {
    filename: `${fileBase}.xlsx`,
    content: XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
}

function htmlTable(rows: SheetRow[], emptyText: string, format: (row: SheetRow) => SheetRow = (r) => r): string {
  const [header, ...body] = rows;
  const head = `<tr>${header.map((h) => `<th>${h}</th>`).join("")}</tr>`;
  const content = body.length
    ? body.map((row) => `<tr>${format(row).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan='${header.length}'>${emptyText}</td></tr>`;
  return `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;">${head}${content}</table>`;
}

const ATTACHMENT_NOTE = `<p style="color:#64748b;">The full report is attached as an Excel file.</p>`;

function daysOverdue(dueDate: Date | string | undefined, now = new Date()): number {
  if (!dueDate) return 0;
  return Math.max(0, Math.floor((now.getTime() - new Date(dueDate).getTime()) / (1000 * 60 * 60 * 24)));
}

async function buildMonthlyReport() {
  const db = await getDb();
  const ordersCol = db.collection<Order>("orders");
  const invoicesCol = db.collection<Invoice>("invoices");
  const { from, to } = monthRange();

  const [orders, aging] = await Promise.all([
    ordersCol.find({ orderDate: { $gte: from, $lte: to } }).sort({ orderDate: 1 }).toArray(),
    invoicesCol
      .find({ balanceAmount: { $gt: 0 }, status: { $nin: ["PAID", "CANCELLED"] } })
      .sort({ dueDate: 1 })
      .toArray(),
  ]);

  const billable = orders.filter((o) => !["DRAFT", "CANCELLED"].includes(String(o.status)));
  const revenueMtd = billable.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const totalOutstanding = aging.reduce((s, a) => s + Number(a.balanceAmount || 0), 0);
  const monthLabel = new Date().toLocaleString("en-IN", { month: "long", year: "numeric" });

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto;">
      <h1 style="color: #1e40af;">Daichi International — Monthly Management Report</h1>
      <p style="color: #64748b;">Period: ${monthLabel}</p>
      <ul>
        <li><strong>Orders this month:</strong> ${orders.length}</li>
        <li><strong>Revenue (MTD):</strong> ${inr(revenueMtd)}</li>
        <li><strong>Outstanding receivables:</strong> ${inr(totalOutstanding)} (${aging.length} invoices)</li>
      </ul>
      ${ATTACHMENT_NOTE}
      <p style="margin-top: 24px; font-size: 12px; color: #94a3b8;">Generated by Daichi AgriFlow ERP.</p>
    </div>
  `;

  const sheets = [
    {
      name: "Summary",
      rows: [
        ["Metric", "Value"],
        ["Period", monthLabel],
        ["Orders this month", orders.length],
        ["Revenue (MTD) ₹", revenueMtd],
        ["Outstanding receivables ₹", totalOutstanding],
        ["Open invoices", aging.length],
      ] as SheetRow[],
    },
    {
      name: "Orders",
      rows: [
        ["Order No", "Date", "Dealer", "City", "Status", "Amount ₹"],
        ...orders.map((o) => [
          o.orderNumber || "",
          o.orderDate ? new Date(o.orderDate).toLocaleDateString("en-IN") : "",
          o.dealerName || "",
          o.dealerCity || "",
          String(o.status || ""),
          Number(o.totalAmount || 0),
        ]),
      ] as SheetRow[],
    },
    {
      name: "Outstanding",
      rows: [
        ["Invoice", "Dealer", "Due date", "Days overdue", "Balance ₹"],
        ...aging.map((inv) => [
          inv.invoiceNumber || "",
          inv.dealerName || "",
          inv.dueDate ? new Date(inv.dueDate).toLocaleDateString("en-IN") : "",
          daysOverdue(inv.dueDate),
          Number(inv.balanceAmount || 0),
        ]),
      ] as SheetRow[],
    },
  ];

  return { html, sheets, monthLabel };
}

async function buildMonthlyReportHtml(): Promise<string> {
  return (await buildMonthlyReport()).html;
}

function emailShell(title: string, body: string): string {
  return `
    <div style="font-family: Arial, sans-serif; max-width: 720px; margin: 0 auto;">
      <h1 style="color: #14532d;">${title}</h1>
      ${body}
      ${ATTACHMENT_NOTE}
      <p style="margin-top: 24px; font-size: 12px; color: #94a3b8;">Generated by Daichi AgriFlow ERP.</p>
    </div>
  `;
}

const inrCols = (cols: number[]) => (row: SheetRow) => row.map((c, i) => (cols.includes(i) ? inr(Number(c)) : c));

async function buildReportEmail(type: ReportType): Promise<ReportEmail> {
  const monthLabel = new Date().toLocaleString("en-IN", { month: "long", year: "numeric" });
  const fileMonth = monthLabel.replace(/\s+/g, "-");
  if (type === "monthly") {
    const monthly = await buildMonthlyReport();
    return {
      subject: `Daichi — Monthly report (${monthLabel})`,
      html: monthly.html,
      attachments: [workbookAttachment(`Daichi-Monthly-Report-${fileMonth}`, monthly.sheets)],
    };
  }

  const db = await getDb();
  const { from, to } = monthRange();

  if (type === "sales") {
    const orders = await db
      .collection<Order>("orders")
      .find({ orderDate: { $gte: from, $lte: to }, status: { $nin: ["DRAFT", "CANCELLED"] } })
      .sort({ orderDate: 1 })
      .toArray();
    const revenue = orders.reduce((sum, order) => sum + Number(order.totalAmount || 0), 0);
    const byZone = new Map<string, { orders: number; revenue: number }>();
    for (const order of orders) {
      const zone = order.dealerCity || "Unassigned";
      const row = byZone.get(zone) || { orders: 0, revenue: 0 };
      row.orders += 1;
      row.revenue += Number(order.totalAmount || 0);
      byZone.set(zone, row);
    }
    const zoneRows: SheetRow[] = [
      ["Zone", "Orders", "Revenue ₹"],
      ...[...byZone.entries()].map(([zone, row]) => [zone, row.orders, row.revenue]),
    ];
    const orderRows: SheetRow[] = [
      ["Order No", "Date", "Dealer", "City", "Status", "Amount ₹"],
      ...orders.map((o) => [
        o.orderNumber || "",
        o.orderDate ? new Date(o.orderDate).toLocaleDateString("en-IN") : "",
        o.dealerName || "",
        o.dealerCity || "",
        String(o.status || ""),
        Number(o.totalAmount || 0),
      ]),
    ];
    return {
      subject: `Daichi — Sales report (${monthLabel})`,
      html: emailShell(
        `Sales report — ${monthLabel}`,
        `<p><strong>Orders:</strong> ${orders.length} &nbsp; <strong>Revenue:</strong> ${inr(revenue)}</p>
         ${htmlTable(zoneRows, "No orders this month", inrCols([2]))}`
      ),
      attachments: [
        workbookAttachment(`Daichi-Sales-Report-${fileMonth}`, [
          { name: "By zone", rows: zoneRows },
          { name: "Orders", rows: orderRows },
        ]),
      ],
    };
  }

  if (type === "aging") {
    const invoices = await db
      .collection<Invoice>("invoices")
      .find({ balanceAmount: { $gt: 0 }, status: { $nin: ["PAID", "CANCELLED"] } })
      .sort({ dueDate: 1 })
      .toArray();
    const total = invoices.reduce((sum, invoice) => sum + Number(invoice.balanceAmount || 0), 0);
    const rows: SheetRow[] = [
      ["Invoice", "Dealer", "Days overdue", "Balance ₹"],
      ...invoices.map((invoice) => [
        invoice.invoiceNumber || "",
        invoice.dealerName || "—",
        daysOverdue(invoice.dueDate),
        Number(invoice.balanceAmount || 0),
      ]),
    ];
    return {
      subject: "Daichi — Aging report",
      html: emailShell(
        "Outstanding aging report",
        `<p><strong>Open invoices:</strong> ${invoices.length} &nbsp; <strong>Balance:</strong> ${inr(total)}</p>
         ${htmlTable(rows.slice(0, 26), "No outstanding invoices", inrCols([3]))}`
      ),
      attachments: [workbookAttachment("Daichi-Aging-Report", [{ name: "Outstanding", rows }])],
    };
  }

  const invoicesCol = db.collection<Invoice>("invoices");
  const match = {
    invoiceDate: { $gte: from, $lte: to },
    status: { $nin: ["DRAFT", "CANCELLED"] },
  };

  if (type === "products") {
    const products = await invoicesCol
      .aggregate<{ productName?: string; productCode?: string; quantity: number; revenue: number }>([
        { $match: match },
        { $unwind: "$items" },
        {
          $group: {
            _id: { name: "$items.productName", code: "$items.productCode" },
            quantity: { $sum: "$items.quantity" },
            revenue: { $sum: "$items.totalAmount" },
          },
        },
        { $sort: { revenue: -1 } },
        {
          $project: {
            _id: 0,
            productName: "$_id.name",
            productCode: "$_id.code",
            quantity: 1,
            revenue: 1,
          },
        },
      ])
      .toArray();
    const rows: SheetRow[] = [
      ["Product", "Code", "Qty", "Revenue ₹"],
      ...products.map((row) => [row.productName || "—", row.productCode || "—", row.quantity, row.revenue]),
    ];
    return {
      subject: `Daichi — Product report (${monthLabel})`,
      html: emailShell(
        `Product report — ${monthLabel}`,
        htmlTable(rows.slice(0, 16), "No invoices this month", inrCols([3]))
      ),
      attachments: [workbookAttachment(`Daichi-Product-Report-${fileMonth}`, [{ name: "Products", rows }])],
    };
  }

  const dealers = await invoicesCol
    .aggregate<{ dealerName?: string; city?: string; revenue: number; invoices: number; outstanding: number }>([
      { $match: match },
      {
        $group: {
          _id: { name: "$dealerName", city: "$dealerCity" },
          revenue: { $sum: "$totalAmount" },
          invoices: { $sum: 1 },
          outstanding: { $sum: "$balanceAmount" },
        },
      },
      { $sort: { revenue: -1 } },
      {
        $project: {
          _id: 0,
          dealerName: "$_id.name",
          city: "$_id.city",
          revenue: 1,
          invoices: 1,
          outstanding: 1,
        },
      },
    ])
    .toArray();
  const rows: SheetRow[] = [
    ["Dealer", "City", "Invoices", "Revenue ₹", "Outstanding ₹"],
    ...dealers.map((row) => [row.dealerName || "—", row.city || "—", row.invoices, row.revenue, row.outstanding]),
  ];
  return {
    subject: `Daichi — Dealer report (${monthLabel})`,
    html: emailShell(
      `Dealer report — ${monthLabel}`,
      htmlTable(rows.slice(0, 16), "No invoices this month", inrCols([3, 4]))
    ),
    attachments: [workbookAttachment(`Daichi-Dealer-Report-${fileMonth}`, [{ name: "Dealers", rows }])],
  };
}

export default router;
