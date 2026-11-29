const crypto = require("node:crypto");

const BATCH_SIZE = 20;
const IN_FLIGHT_GRACE_MS = 2 * 60 * 1000;
const REFUND_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REFUND_AGE_MS = REFUND_RETRY_WINDOW_MS;
const SHOPEEPAY_START_MINUTE = 6 * 60;
const SHOPEEPAY_END_MINUTE = 23 * 60 + 50;

function getConfig() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;
  const serverKey = process.env.MIDTRANS_WORKER_SERVER_KEY;
  const mode = String(process.env.MIDTRANS_MODE || "").toLowerCase();

  if (!supabaseUrl || !supabaseKey || !serverKey) {
    throw new Error("Konfigurasi Supabase atau MIDTRANS_WORKER_SERVER_KEY belum lengkap");
  }

  const baseUrl =
    mode === "production" || mode === "prod"
      ? "https://api.midtrans.com"
      : mode === "sandbox"
        ? "https://api.sandbox.midtrans.com"
        : null;

  if (!baseUrl) {
    throw new Error("MIDTRANS_MODE harus sandbox atau production");
  }

  return {
    supabaseUrl: supabaseUrl.replace(/\/+$/, ""),
    supabaseKey,
    serverKey,
    baseUrl
  };
}

async function supabaseRequest(path, options = {}) {
  const config = getConfig();

  return fetch(`${config.supabaseUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: config.supabaseKey,
      Authorization: `Bearer ${config.supabaseKey}`,
      "Content-Type": "application/json",
      ...options.headers
    },
    signal: options.signal || AbortSignal.timeout(15000)
  });
}

async function readEligibleOrders() {
  const query = new URLSearchParams({
    select: [
      "order_id",
      "midtrans_transaction_id",
      "created_at",
      "selling_price",
      "payment_status",
      "topup_status",
      "refund_status",
      "refund_key",
      "refund_amount",
      "refund_requested_at"
    ].join(","),
    payment_status: "eq.paid",
    topup_status: "eq.failed",
    refund_status: "in.(not_requested,requesting,requested)",
    order: "created_at.asc",
    limit: String(BATCH_SIZE)
  });

  const response = await supabaseRequest(`orders?${query}`);
  const raw = await response.text();

  if (!response.ok) {
    throw new Error(`Gagal mengambil pesanan: ${raw}`);
  }

  return raw ? JSON.parse(raw) : [];
}

async function patchOrder(orderId, filters, values) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,
    ...filters
  });

  const response = await supabaseRequest(`orders?${params}`, {
    method: "PATCH",
    headers: {
      Prefer: "return=representation"
    },
    body: JSON.stringify(values)
  });

  const raw = await response.text();

  if (!response.ok) {
    throw new Error(`Gagal memperbarui pesanan: ${raw}`);
  }

  return raw ? JSON.parse(raw) : [];
}

function makeRefundKey(orderId) {
  return `TCV2-REF-${crypto
    .createHash("sha256")
    .update(String(orderId))
    .digest("hex")
    .slice(0, 32)}`;
}

function midtransHeaders() {
  const { serverKey } = getConfig();

  return {
    Authorization:
      `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "transaction-source": "SNAP_API"
  };
}

function getTransactionId(order) {
  const transactionId = String(
    order.midtrans_transaction_id || ""
  ).trim();

  if (!transactionId) {
    throw new Error("midtrans_transaction_id kosong di database");
  }

  return transactionId;
}

async function midtransRequest(order, action, body = null) {
  const { baseUrl } = getConfig();
  const transactionId = getTransactionId(order);

  const url =
    `${baseUrl}/v2/${encodeURIComponent(transactionId)}/${action}`;

  const response = await fetch(url, {
    method: action === "status" ? "GET" : "POST",
    headers: midtransHeaders(),
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000)
  });

  const raw = await response.text();
  let data;

  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Respons Midtrans ${action} bukan JSON valid`);
  }

  if (!response.ok) {
    throw new Error(`Midtrans ${action} gagal (${response.status}): ${raw}`);
  }

  return data;
}

async function midtransStatus(order) {
  const expectedTransactionId = getTransactionId(order);
  const data = await midtransRequest(order, "status");

  if (String(data.transaction_id || "") !== expectedTransactionId) {
    throw new Error("Transaction ID pada respons Midtrans tidak cocok");
  }

  if (String(data.order_id || "") !== String(order.order_id)) {
    throw new Error("Order ID pada respons Midtrans tidak cocok");
  }

  if (!data.payment_type || !data.transaction_status) {
    throw new Error("Data status atau metode pembayaran Midtrans tidak lengkap");
  }

  return data;
}

function parseMidtransDate(value) {
  if (!value) return null;

  let input = String(value).trim();

  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(input)) {
    input = input.replace(" ", "T") + "+07:00";
  }

  const date = new Date(input);

  return Number.isNaN(date.getTime()) ? null : date;
}

function addCalendarMonths(date, months) {
  const result = new Date(date.getTime());
  const day = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(
    result.getFullYear(),
    result.getMonth() + 1,
    0
  ).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}

function getPaymentEligibility(status) {
  const paymentType = String(status.payment_type || "").toLowerCase();
  const settlementDate = parseMidtransDate(
    status.settlement_time || status.transaction_time
  );

  if (!settlementDate) {
    return {
      allowed: false,
      reason: "Waktu transaksi/settlement Midtrans tidak tersedia atau tidak valid"
    };
  }

  const now = new Date();
  if (settlementDate.getTime() > now.getTime()) {
    return {
      allowed: false,
      reason: "Waktu settlement Midtrans berada di masa depan"
    };
  }

  let deadline;
  switch (paymentType) {
    case "credit_card":
      deadline = addCalendarMonths(settlementDate, 6);
      break;
    case "gopay":
      // Menggunakan batas konservatif 45 hari.
      deadline = new Date(settlementDate.getTime() + 45 * 86400000);
      break;
    case "shopeepay": {
      deadline = new Date(settlementDate.getTime() + 365 * 86400000);
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jakarta",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
      }).formatToParts(now);
      const hour = Number(parts.find(part => part.type === "hour")?.value);
      const minute = Number(parts.find(part => part.type === "minute")?.value);
      const localMinute = hour * 60 + minute;
      if (
        localMinute < SHOPEEPAY_START_MINUTE ||
        localMinute > SHOPEEPAY_END_MINUTE
      ) {
        return {
          allowed: false,
          reason: "Refund ShopeePay hanya dapat diajukan pukul 06.00–23.50 WIB"
        };
      }
      break;
    }
    case "dana":
      deadline = new Date(settlementDate.getTime() + 45 * 86400000);
      break;
    case "ovo":
      // TOKOCV2 diperlakukan sebagai merchant reguler, bukan OTA.
      deadline = new Date(settlementDate.getTime() + 7 * 86400000);
      break;
    case "qris":
      // Jenis QRIS on-us/off-us tidak dapat dipastikan dari payment_type saja.
      // Batas off-us terpendek dipakai untuk mencegah refund melewati jendela.
      deadline = new Date(settlementDate.getTime() + 7 * 86400000);
      break;
    case "kredivo":
      deadline = new Date(settlementDate.getTime() + 14 * 86400000);
      break;
    case "akulaku":
      deadline = addCalendarMonths(settlementDate, 6);
      break;
    default:
      return {
        allowed: false,
        reason: `Metode ${paymentType || "tidak diketahui"} tidak didukung Refund API Midtrans`
      };
  }

  if (now.getTime() > deadline.getTime()) {
    return {
      allowed: false,
      reason: `Batas waktu refund ${paymentType} telah terlewati`
    };
  }

  return { allowed: true, paymentType, deadline: deadline.toISOString() };
}

async function sendRefund(order, amount, key, expectedStatus) {
  const data = await midtransRequest(order, "refund", {
    refund_key: key,
    amount,
    reason: "Top-up Digiflazz gagal"
  });

  if (String(data.status_code || "") !== "200") {
    throw new Error(
      `Refund tidak mendapat persetujuan sukses: ${JSON.stringify(data)}`
    );
  }

  // Cocokkan setiap identitas/nominal yang dikirim Midtrans.
  // Field yang tidak ada akan diverifikasi melalui Get Status + refunds[].
  if (
    data.transaction_id != null &&
    String(data.transaction_id) !== getTransactionId(order)
  ) {
    throw new Error("Transaction ID pada respons refund tidak cocok");
  }
  if (
    data.order_id != null &&
    String(data.order_id) !== String(order.order_id)
  ) {
    throw new Error("Order ID pada respons refund tidak cocok");
  }
  if (
    data.payment_type != null &&
    String(data.payment_type).toLowerCase() !==
      String(expectedStatus.payment_type || "").toLowerCase()
  ) {
    throw new Error("Metode pembayaran pada respons refund tidak cocok");
  }
  if (
    data.gross_amount != null &&
    Number(data.gross_amount) !== amount
  ) {
    throw new Error("Gross amount pada respons refund tidak cocok");
  }
  if (data.refund_key != null && String(data.refund_key) !== key) {
    throw new Error("Refund key pada respons Midtrans tidak cocok");
  }
  if (
    data.refund_amount != null &&
    Number(data.refund_amount) !== amount
  ) {
    throw new Error("Nominal refund pada respons Midtrans tidak cocok");
  }

  const responseStatus = String(data.transaction_status || "").toLowerCase();
  if (
    responseStatus &&
    !["refund", "partial_refund"].includes(responseStatus)
  ) {
    throw new Error(`Status transaksi setelah refund tidak valid: ${responseStatus}`);
  }

  return data;
}

async function markReview(order, message) {
  const updated = await patchOrder(
    order.order_id,
    {
      refund_status: "in.(not_requested,requesting,requested)"
    },
    {
      refund_status: "needs_review"
    }
  );

  console.error("REFUND_WORKER_NEEDS_REVIEW:", {
    order_id: order.order_id,
    updated: updated.length > 0,
    message
  });

  return updated.length > 0;
}

function getRequestAge(order) {
  if (!order.refund_requested_at) return null;

  const timestamp = new Date(order.refund_requested_at).getTime();

  if (!Number.isFinite(timestamp)) return null;

  const age = Date.now() - timestamp;
  return age >= 0 ? age : null;
}

async function reconcileRefund(order, status) {
  const key = order.refund_key || makeRefundKey(order.order_id);
  const amount = Number(order.refund_amount || order.selling_price);

  const refunds = Array.isArray(status.refunds)
    ? status.refunds
    : [];

  const sameKey = refunds.find(item =>
    String(item.refund_key || "") === key
  );

  if (sameKey && Number(sameKey.refund_amount) !== amount) {
    return "mismatch";
  }

  if (!sameKey) {
    if (Number(status.refund_amount || 0) > 0) {
      return "mismatch";
    }

    return "not_found";
  }

  const confirmedAt = sameKey.bank_confirmed_at
    ? parseMidtransDate(sameKey.bank_confirmed_at)
    : null;

  const createdAt = sameKey.created_at
    ? parseMidtransDate(sameKey.created_at)
    : null;

  const requestedAt =
    order.refund_requested_at || createdAt?.toISOString() || null;

  if (!requestedAt) {
    return "missing_request_time";
  }

  const confirmed = Boolean(confirmedAt);

  const values = {
    refund_status: confirmed ? "confirmed" : "requested",
    refund_key: key,
    refund_amount: amount,
    refund_requested_at: requestedAt,
    ...(confirmed
      ? { refund_confirmed_at: confirmedAt.toISOString() }
      : {})
  };

  const updated = await patchOrder(
    order.order_id,
    {
      refund_status: "in.(not_requested,requesting,requested)"
    },
    values
  );

  if (!updated.length) {
    console.error("REFUND_WORKER_RECONCILE_NOT_UPDATED:", {
      order_id: order.order_id
    });

    return "not_updated";
  }

  return confirmed ? "confirmed" : "pending";
}

async function markRefundRequested(order, key, amount) {
  const updated = await patchOrder(
    order.order_id,
    {
      refund_status: "in.(requesting,requested)",
      refund_key: `eq.${key}`
    },
    {
      refund_status: "requested",
      refund_key: key,
      refund_amount: amount
    }
  );

  if (!updated.length) {
    console.error("REFUND_WORKER_REQUEST_STATE_NOT_SAVED:", {
      order_id: order.order_id
    });

    return false;
  }

  return true;
}

function getRefundAmount(order) {
  const amount = Number(order.selling_price);

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Nominal penjualan tidak valid");
  }

  if (
    order.refund_amount != null &&
    Number(order.refund_amount) !== amount
  ) {
    throw new Error("Nominal refund tidak cocok dengan harga jual");
  }

  return amount;
}

async function processOrder(order) {
  const orderId = String(order.order_id);

  if (
    order.payment_status !== "paid" ||
    order.topup_status !== "failed"
  ) {
    return "skipped";
  }

  let amount;
  try {
    amount = getRefundAmount(order);
  } catch (error) {
    await markReview(order, error.message);
    return "needs_review";
  }

  const key = order.refund_key || makeRefundKey(orderId);
  const existingRequest =
    ["requesting", "requested"].includes(order.refund_status);
  const requestAge = existingRequest ? getRequestAge(order) : null;

  if (existingRequest && requestAge === null) {
    await markReview(order, "Waktu permintaan refund kosong atau tidak valid");
    return "needs_review";
  }

  if (existingRequest && requestAge >= MAX_REFUND_AGE_MS) {
    await markReview(order, "Batas retry refund 7 hari telah terlewati");
    return "needs_review";
  }

  if (
    existingRequest &&
    requestAge < IN_FLIGHT_GRACE_MS
  ) {
    return "in_flight";
  }

  const status = await midtransStatus(order);

  if (Number(status.gross_amount) !== amount) {
    await markReview(order, "Nominal pembayaran Midtrans tidak cocok");
    return "needs_review";
  }

  const transactionStatus = String(
    status.transaction_status || ""
  ).toLowerCase();

  const reconciliation = await reconcileRefund(order, status);
  if (reconciliation === "confirmed") return "reconciled";
  if (reconciliation === "pending") return "refund_pending";

  if (
    reconciliation === "not_updated" ||
    reconciliation === "mismatch" ||
    reconciliation === "missing_request_time"
  ) {
    await markReview(
      order,
      `Hasil rekonsiliasi refund tidak aman: ${reconciliation}`
    );
    return "needs_review";
  }

  if (
    Number(status.refund_amount || 0) > 0 ||
    transactionStatus === "refund" ||
    transactionStatus === "partial_refund"
  ) {
    await markReview(
      order,
      "Refund sudah terdeteksi tetapi refund_key tidak cocok"
    );
    return "needs_review";
  }

  if (transactionStatus !== "settlement") {
    if (transactionStatus === "pending") return "waiting_payment";

    await markReview(
      order,
      `Status Midtrans ${transactionStatus} bukan settlement; perlu pemeriksaan atau pembatalan manual`
    );
    return "needs_review";
  }

  const eligibility = getPaymentEligibility(status);
  if (!eligibility.allowed) {
    await markReview(order, eligibility.reason);
    return "needs_review";
  }

  if (process.env.MIDTRANS_AUTO_REFUND !== "true") {
    return "auto_refund_disabled";
  }

  if (existingRequest) {
    // Retry hanya setelah status Midtrans diperiksa dan refund_key yang sama
    // tidak ditemukan. Idempotency key tetap sama untuk mencegah refund ganda.
    try {
      await sendRefund(order, amount, key, status);
    } catch (error) {
      console.error("REFUND_WORKER_RETRY_ERROR:", {
        order_id: orderId,
        message: error.message
      });

      try {
        const afterError = await midtransStatus(order);
        const result = await reconcileRefund(order, afterError);
        if (result === "confirmed") return "reconciled";
        if (result === "pending") return "refund_pending";
        if (result === "mismatch" || result === "missing_request_time") {
          await markReview(order, "Hasil retry refund tidak cocok");
          return "needs_review";
        }
      } catch (checkError) {
        console.error("REFUND_WORKER_RETRY_RECHECK_ERROR:", {
          order_id: orderId,
          message: checkError.message
        });
      }
      return "refund_unconfirmed";
    }

    const saved = await markRefundRequested(order, key, amount);
    if (!saved) return "refund_unconfirmed";

    const afterRetry = await midtransStatus(order);
    const afterRetryResult = await reconcileRefund(order, afterRetry);
    if (afterRetryResult === "confirmed") return "reconciled";
    if (afterRetryResult === "pending") return "refund_pending";
    if (
      afterRetryResult === "mismatch" ||
      afterRetryResult === "missing_request_time"
    ) {
      await markReview(order, "Respons setelah retry refund tidak cocok");
      return "needs_review";
    }
    return "refund_retried";
  }

  if (order.refund_status !== "not_requested") {
    return "skipped";
  }

  const claimed = await patchOrder(
    orderId,
    {
      payment_status: "eq.paid",
      topup_status: "eq.failed",
      refund_status: "eq.not_requested"
    },
    {
      refund_status: "requesting",
      refund_key: key,
      refund_amount: amount,
      refund_requested_at: new Date().toISOString()
    }
  );

  if (!claimed.length) return "already_claimed";

  // Pemeriksaan kedua tepat sebelum permintaan refund dikirim.
  const latestStatus = await midtransStatus(order);
  if (
    Number(latestStatus.gross_amount) !== amount ||
    String(latestStatus.transaction_status || "").toLowerCase() !== "settlement"
  ) {
    await markReview(order, "Status atau nominal transaksi berubah sebelum refund");
    return "needs_review";
  }

  const latestEligibility = getPaymentEligibility(latestStatus);
  if (!latestEligibility.allowed) {
    await markReview(order, latestEligibility.reason);
    return "needs_review";
  }

  const latestReconciliation = await reconcileRefund(order, latestStatus);
  if (latestReconciliation === "confirmed") return "reconciled";
  if (latestReconciliation === "pending") return "refund_pending";
  if (
    latestReconciliation === "not_updated" ||
    latestReconciliation === "mismatch" ||
    latestReconciliation === "missing_request_time"
  ) {
    await markReview(
      order,
      `Pemeriksaan ulang refund tidak aman: ${latestReconciliation}`
    );
    return "needs_review";
  }

  if (Number(latestStatus.refund_amount || 0) > 0) {
    await markReview(order, "Refund lain terdeteksi sebelum pengiriman");
    return "needs_review";
  }

  try {
    await sendRefund(order, amount, key, latestStatus);
  } catch (error) {
    console.error("REFUND_WORKER_REQUEST_ERROR:", {
      order_id: orderId,
      message: error.message
    });

    try {
      const afterError = await midtransStatus(order);
      const result = await reconcileRefund(order, afterError);
      if (result === "confirmed") return "reconciled";
      if (result === "pending") return "refund_pending";
      if (result === "mismatch" || result === "missing_request_time") {
        await markReview(order, "Hasil refund setelah error tidak cocok");
        return "needs_review";
      }
    } catch (checkError) {
      console.error("REFUND_WORKER_RECHECK_ERROR:", {
        order_id: orderId,
        message: checkError.message
      });
    }
    return "refund_unconfirmed";
  }

  const saved = await markRefundRequested(order, key, amount);
  if (!saved) return "refund_unconfirmed";

  const after = await midtransStatus(order);
  const afterResult = await reconcileRefund(order, after);
  if (afterResult === "confirmed") return "reconciled";
  if (afterResult === "pending") return "refund_pending";
  if (
    afterResult === "mismatch" ||
    afterResult === "missing_request_time"
  ) {
    await markReview(order, "Respons refund setelah pengiriman tidak cocok");
    return "needs_review";
  }
  if (afterResult === "not_updated") return "refund_unconfirmed";
  return "refund_submitted";
}

function safeAuthorizationMatch(actual, expected) {
  const actualBuffer = Buffer.from(String(actual || ""));
  const expectedBuffer = Buffer.from(`Bearer ${expected || ""}`);

  return (
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  const secret = process.env.CRON_SECRET;

  if (!secret || !safeAuthorizationMatch(req.headers.authorization, secret)) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized"
    });
  }

  try {
    const orders = await readEligibleOrders();

    const summary = {
      checked: orders.length,
      reconciled: 0,
      refund_submitted: 0,
      refund_retried: 0,
      refund_pending: 0,
      auto_refund_disabled: 0,
      refund_unconfirmed: 0,
      in_flight: 0,
      waiting_payment: 0,
      already_claimed: 0,
      needs_review: 0,
      errors: 0,
      skipped: 0
    };

    for (const order of orders) {
      try {
        const result = await processOrder(order);

        if (result === "reconciled") {
          summary.reconciled++;
        } else if (result === "refund_submitted") {
          summary.refund_submitted++;
        } else if (result === "refund_retried") {
          summary.refund_retried++;
        } else if (result === "refund_pending") {
          summary.refund_pending++;
        } else if (result === "auto_refund_disabled") {
          summary.auto_refund_disabled++;
        } else if (result === "refund_unconfirmed") {
          summary.refund_unconfirmed++;
        } else if (result === "in_flight") {
          summary.in_flight++;
        } else if (result === "waiting_payment") {
          summary.waiting_payment++;
        } else if (result === "already_claimed") {
          summary.already_claimed++;
        } else if (result === "needs_review") {
          summary.needs_review++;
        } else {
          summary.skipped++;
        }
      } catch (error) {
        summary.errors++;

        console.error("REFUND_WORKER_ORDER_ERROR:", {
          order_id: order.order_id,
          message: error.message
        });
      }
    }

    console.log("REFUND_WORKER_COMPLETED:", summary);

    return res.status(200).json({
      success: true,
      message: "Refund worker selesai",
      ...summary
    });
  } catch (error) {
    console.error("REFUND_WORKER_FATAL:", error.message);

    return res.status(500).json({
      success: false,
      message: "Refund worker gagal dijalankan"
    });
  }
};
