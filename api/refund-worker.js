const crypto = require("node:crypto");

const BATCH_SIZE = 20;
const REQUEST_TIMEOUT_MS = 20000;
const IN_FLIGHT_GRACE_MS = 2 * 60 * 1000;
const MAX_REFUND_RETRY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const JAKARTA_TZ = "Asia/Jakarta";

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

  if (!baseUrl) throw new Error("MIDTRANS_MODE harus sandbox atau production");

  return {
    supabaseUrl: supabaseUrl.replace(/\/+$/, ""),
    supabaseKey,
    serverKey,
    baseUrl,
    isProduction: mode === "production" || mode === "prod"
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
      "order_id", "midtrans_transaction_id", "created_at", "selling_price",
      "payment_status", "topup_status", "refund_status", "refund_key",
      "refund_amount", "refund_requested_at"
    ].join(","),
    payment_status: "eq.paid",
    topup_status: "eq.failed",
    refund_status: "in.(not_requested,requesting,requested)",
    order: "created_at.asc",
    limit: String(BATCH_SIZE)
  });

  const response = await supabaseRequest(`orders?${query}`);
  const raw = await response.text();
  if (!response.ok) throw new Error(`Gagal mengambil pesanan: ${raw}`);
  return raw ? JSON.parse(raw) : [];
}

async function patchOrder(orderId, filters, values) {
  const params = new URLSearchParams({ order_id: `eq.${orderId}`, ...filters });
  const response = await supabaseRequest(`orders?${params}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(values)
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Gagal memperbarui pesanan: ${raw}`);
  return raw ? JSON.parse(raw) : [];
}

function makeRefundKey(orderId) {
  return `TCV2-REF-${crypto.createHash("sha256")
    .update(String(orderId)).digest("hex").slice(0, 32)}`;
}

function midtransHeaders() {
  const { serverKey } = getConfig();
  return {
    Authorization: `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "transaction-source": "SNAP_API"
  };
}

function getTransactionId(order) {
  const id = String(order.midtrans_transaction_id || "").trim();
  if (!id) throw new Error("midtrans_transaction_id kosong di database");
  return id;
}

async function midtransRequest(order, action, body = null) {
  const { baseUrl } = getConfig();
  const transactionId = getTransactionId(order);
  const response = await fetch(
    `${baseUrl}/v2/${encodeURIComponent(transactionId)}/${action}`,
    {
      method: action === "status" ? "GET" : "POST",
      headers: midtransHeaders(),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
  );

  const raw = await response.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Respons Midtrans ${action} bukan JSON valid`);
  }
  if (!response.ok) {
    const error = new Error(`Midtrans ${action} gagal (${response.status}): ${raw}`);
    error.httpStatus = response.status;
    throw error;
  }
  return data;
}

async function midtransStatus(order) {
  const expectedId = getTransactionId(order);
  const data = await midtransRequest(order, "status");

  if (String(data.transaction_id || "") !== expectedId) {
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

function ageWithin(date, maxDays) {
  const age = Date.now() - date.getTime();
  return age >= 0 && age <= maxDays * 24 * 60 * 60 * 1000;
}

function jakartaMinutesOfDay(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: JAKARTA_TZ,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const hour = Number(parts.find(p => p.type === "hour")?.value);
  const minute = Number(parts.find(p => p.type === "minute")?.value);
  return hour * 60 + minute;
}

function getPaymentEligibility(status) {
  const type = String(status.payment_type || "").toLowerCase();
  const settlement = parseMidtransDate(status.settlement_time || status.transaction_time);

  if (!settlement) {
    return { allowed: false, reason: "Waktu transaksi/settlement Midtrans tidak valid" };
  }

  // Conservative windows: use the shortest generally applicable window
  // where the API status does not identify the issuer/acquirer subtype.
  const limits = {
    credit_card: 180, // conservative versus Midtrans' maximum 6 months
    gopay: 45,        // do not assume 180-day tokenization eligibility
    shopeepay: 365,
    dana: 45,
    ovo: 7,           // regular merchant; do not assume OTA approval
    kredivo: 14,
    akulaku: 180      // conservative versus maximum 6 months
  };

  if (type === "qris") {
    const acquirer = String(status.acquirer || "").toLowerCase().trim();
    const issuer = String(status.issuer || "").toLowerCase().trim();
    const bank = String(status.bank || "").toLowerCase().trim();
    let qrisLimit;

    if (acquirer === "gopay") {
      if (!issuer) {
        return { allowed: false, reason: "QRIS GoPay tidak memiliki data issuer; perlu pemeriksaan manual" };
      }
      qrisLimit = issuer === "gopay" ? 45 : 7;
    } else if (acquirer === "airpay shopee" || acquirer === "shopeepay") {
      if (!issuer) {
        return { allowed: false, reason: "QRIS ShopeePay tidak memiliki data issuer; perlu pemeriksaan manual" };
      }
      const issuerOrBank = `${issuer} ${bank}`;
      if (/(^|\s)(bca|bni|bri)(\s|$)/.test(issuerOrBank) && !["shopeepay", "airpay shopee"].includes(issuer)) {
        return { allowed: false, reason: "QRIS ShopeePay off-us dari BCA/BNI/BRI tidak didukung refund; perlu pemeriksaan manual" };
      }
      qrisLimit = ["shopeepay", "airpay shopee"].includes(issuer) ? 365 : 7;
      const minute = jakartaMinutesOfDay(new Date());
      if (minute < 360 || minute > 1430) {
        return { allowed: false, reason: "Refund QRIS ShopeePay hanya diajukan pukul 06.00–23.50 WIB" };
      }
    } else {
      return { allowed: false, reason: "Acquirer QRIS tidak dikenali; perlu pemeriksaan manual" };
    }

    if (!ageWithin(settlement, qrisLimit)) {
      return { allowed: false, reason: `Batas waktu refund QRIS ${qrisLimit} hari telah terlewati` };
    }
    return { allowed: true, paymentType: type, settlementDate: settlement };
  }

  if (!Object.prototype.hasOwnProperty.call(limits, type)) {
    return { allowed: false, reason: `Metode ${type || "tidak diketahui"} tidak didukung refund API; perlu pemeriksaan manual` };
  }

  if (!ageWithin(settlement, limits[type])) {
    return { allowed: false, reason: `Batas waktu refund konservatif untuk ${type} (${limits[type]} hari) telah terlewati` };
  }

  if (type === "shopeepay") {
    const minute = jakartaMinutesOfDay(new Date());
    if (minute < 360 || minute > 1430) {
      return { allowed: false, reason: "Refund ShopeePay hanya diajukan pukul 06.00–23.50 WIB" };
    }
  }

  // Use conservative eligibility for GoPay and OVO; do not assume special
  // merchant categories or longer tokenization/OTA windows.
  return { allowed: true, paymentType: type, settlementDate: settlement };
}

function validateRefundResponse(data, order, amount, key, expectedStatus) {
  if (String(data.status_code || "") !== "200") {
    throw new Error(`Refund tidak mendapat persetujuan sukses: ${JSON.stringify(data)}`);
  }

  // DANA's documented Refund API response uses transaction_id in order_id.
  // Other flows may return the merchant order_id. Accept only either exact ID.
  const returnedOrderId = String(data.order_id || "");
  const expectedOrderIds = new Set([
    String(order.order_id),
    getTransactionId(order)
  ]);
  if (!expectedOrderIds.has(returnedOrderId)) {
    throw new Error("Order/transaction ID pada respons refund tidak cocok");
  }

  if (data.payment_type != null &&
      String(data.payment_type).toLowerCase() !== String(expectedStatus.payment_type).toLowerCase()) {
    throw new Error("Metode pembayaran pada respons refund tidak cocok");
  }
  if (data.gross_amount != null && Number(data.gross_amount) !== amount) {
    throw new Error("Gross amount pada respons refund tidak cocok");
  }
  if (data.refund_key != null && String(data.refund_key) !== key) {
    throw new Error("Refund key pada respons Midtrans tidak cocok");
  }
  if (data.refund_amount != null && Number(data.refund_amount) !== amount) {
    throw new Error("Nominal refund pada respons Midtrans tidak cocok");
  }
  if (data.transaction_status != null &&
      !["refund", "partial_refund"].includes(String(data.transaction_status).toLowerCase())) {
    throw new Error("Status transaksi pada respons refund belum menunjukkan refund");
  }
  return data;
}

async function sendRefund(order, amount, key, expectedStatus) {
  const data = await midtransRequest(order, "refund", {
    refund_key: key,
    amount,
    reason: "Top-up Digiflazz gagal"
  });
  return validateRefundResponse(data, order, amount, key, expectedStatus);
}

async function markReview(order, message) {
  const updated = await patchOrder(order.order_id, {
    refund_status: "in.(not_requested,requesting,requested)"
  }, { refund_status: "needs_review" });

  console.error("REFUND_WORKER_NEEDS_REVIEW:", {
    order_id: order.order_id, updated: updated.length > 0, message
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
  const refunds = Array.isArray(status.refunds) ? status.refunds : [];
  const sameKey = refunds.find(item => String(item.refund_key || "") === key);

  if (sameKey && Number(sameKey.refund_amount) !== amount) return "mismatch";
  if (!sameKey) {
    if (Number(status.refund_amount || 0) > 0 ||
        ["refund", "partial_refund"].includes(String(status.transaction_status).toLowerCase())) {
      return "mismatch";
    }
    return "not_found";
  }

  const confirmedAt = sameKey.bank_confirmed_at
    ? parseMidtransDate(sameKey.bank_confirmed_at) : null;
  const createdAt = sameKey.created_at ? parseMidtransDate(sameKey.created_at) : null;
  const requestedAt = order.refund_requested_at || createdAt?.toISOString() || null;
  if (!requestedAt) return "missing_request_time";

  const confirmed = Boolean(confirmedAt);
  const values = {
    refund_status: confirmed ? "confirmed" : "requested",
    refund_key: key,
    refund_amount: amount,
    refund_requested_at: requestedAt,
    ...(confirmed ? { refund_confirmed_at: confirmedAt.toISOString() } : {})
  };

  const updated = await patchOrder(order.order_id, {
    refund_status: "in.(not_requested,requesting,requested)"
  }, values);

  if (!updated.length) return "not_updated";
  return confirmed ? "confirmed" : "pending";
}

async function markRefundRequested(order, key, amount) {
  const updated = await patchOrder(order.order_id, {
    refund_status: "eq.requesting",
    refund_key: `eq.${key}`
  }, {
    refund_status: "requested",
    refund_key: key,
    refund_amount: amount
  });
  return updated.length > 0;
}

function getRefundAmount(order) {
  const amount = Number(order.selling_price);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Nominal penjualan tidak valid");
  }
  if (order.refund_amount != null && Number(order.refund_amount) !== amount) {
    throw new Error("Nominal refund tidak cocok dengan harga jual");
  }
  return amount;
}

async function getVerifiedSettlement(order, amount) {
  const status = await midtransStatus(order);
  if (Number(status.gross_amount) !== amount) {
    throw new Error("Nominal pembayaran Midtrans tidak cocok");
  }
  if (String(status.transaction_status).toLowerCase() !== "settlement") {
    throw new Error(`Status Midtrans ${status.transaction_status} bukan settlement`);
  }
  return status;
}

function isAutomaticRefundEnabled() {
  if (process.env.MIDTRANS_AUTO_REFUND !== "true") return false;

  const config = getConfig();
  // Production refunds require a second, explicit opt-in so a Sandbox setup
  // cannot accidentally become a live-money refund worker.
  if (config.isProduction && process.env.MIDTRANS_ALLOW_PRODUCTION_REFUND !== "true") {
    return false;
  }
  return true;
}

async function submitClaimedRefund(order, amount, key, status) {
  const eligibility = getPaymentEligibility(status);
  if (!eligibility.allowed) {
    await markReview(order, eligibility.reason);
    return "needs_review";
  }

  const reconciliation = await reconcileRefund(order, status);
  if (reconciliation === "confirmed") return "reconciled";
  if (reconciliation === "pending") return "refund_pending";
  if (reconciliation !== "not_found") {
    await markReview(order, `Pemeriksaan refund tidak aman: ${reconciliation}`);
    return "needs_review";
  }

  if (Number(status.refund_amount || 0) > 0) {
    await markReview(order, "Refund lain terdeteksi sebelum pengiriman");
    return "needs_review";
  }

  try {
    await sendRefund(order, amount, key, status);
  } catch (error) {
    console.error("REFUND_WORKER_REQUEST_ERROR:", {
      order_id: order.order_id, message: error.message
    });

    // Resolve uncertain API outcomes by querying Midtrans before any retry.
    try {
      const afterError = await midtransStatus(order);
      const result = await reconcileRefund(order, afterError);
      if (result === "confirmed") return "reconciled";
      if (result === "pending") return "refund_pending";
      if (result === "mismatch" || result === "missing_request_time" || result === "not_updated") {
        await markReview(order, `Hasil pemeriksaan setelah error tidak aman: ${result}`);
        return "needs_review";
      }
      if (result === "not_found") {
        if (error.httpStatus >= 400 && error.httpStatus < 500 &&
            ![408, 409, 429].includes(error.httpStatus)) {
          await markReview(order, `Midtrans menolak refund dengan HTTP ${error.httpStatus}; perlu pemeriksaan manual`);
          return "needs_review";
        }
        await markRefundRequested(order, key, amount);
        return "refund_unconfirmed";
      }
    } catch (checkError) {
      console.error("REFUND_WORKER_RECHECK_ERROR:", {
        order_id: order.order_id, message: checkError.message
      });
    }
    return "refund_unconfirmed";
  }

  if (!await markRefundRequested(order, key, amount)) {
    return "refund_unconfirmed";
  }

  const after = await midtransStatus(order);
  const afterResult = await reconcileRefund(order, after);
  if (afterResult === "confirmed") return "reconciled";
  if (afterResult === "pending") return "refund_pending";
  if (["mismatch", "missing_request_time", "not_updated"].includes(afterResult)) {
    await markReview(order, `Respons refund setelah pengiriman tidak cocok: ${afterResult}`);
    return "needs_review";
  }
  return "refund_submitted";
}

async function processOrder(order) {
  if (order.payment_status !== "paid" || order.topup_status !== "failed") return "skipped";

  let amount;
  try {
    amount = getRefundAmount(order);
  } catch (error) {
    await markReview(order, error.message);
    return "needs_review";
  }

  const key = order.refund_key || makeRefundKey(order.order_id);
  const existingRequest = ["requesting", "requested"].includes(order.refund_status);

  if (existingRequest) {
    if (!order.refund_key) {
      await markReview(order, "Refund berstatus berjalan tetapi refund_key kosong");
      return "needs_review";
    }
    const requestAge = getRequestAge(order);
    if (requestAge === null) {
      await markReview(order, "Waktu permintaan refund kosong atau tidak valid");
      return "needs_review";
    }
    if (requestAge > MAX_REFUND_RETRY_AGE_MS) {
      await markReview(order, "Batas retry refund 7 hari telah terlewati");
      return "needs_review";
    }
    if (requestAge < IN_FLIGHT_GRACE_MS) return "in_flight";
  }

  let status;
  try {
    status = await midtransStatus(order);
  } catch (error) {
    // A stale "requesting" record cannot safely be assumed unsent.
    if (order.refund_status === "requesting") {
      await markReview(order, `Tidak dapat memastikan hasil permintaan refund: ${error.message}`);
      return "needs_review";
    }
    throw error;
  }

  if (Number(status.gross_amount) !== amount) {
    await markReview(order, "Nominal pembayaran Midtrans tidak cocok");
    return "needs_review";
  }

  const transactionStatus = String(status.transaction_status || "").toLowerCase();
  const reconciliation = await reconcileRefund(order, status);
  if (reconciliation === "confirmed") return "reconciled";
  if (reconciliation === "pending") return "refund_pending";
  if (["not_updated", "mismatch", "missing_request_time"].includes(reconciliation)) {
    await markReview(order, `Hasil rekonsiliasi refund tidak aman: ${reconciliation}`);
    return "needs_review";
  }
  if (Number(status.refund_amount || 0) > 0 ||
      ["refund", "partial_refund"].includes(transactionStatus)) {
    await markReview(order, "Refund sudah terdeteksi tetapi refund_key tidak cocok");
    return "needs_review";
  }
  if (transactionStatus !== "settlement") {
    if (transactionStatus === "pending") return "waiting_payment";
    await markReview(order, `Status Midtrans ${transactionStatus} bukan settlement`);
    return "needs_review";
  }

  const eligibility = getPaymentEligibility(status);
  if (!eligibility.allowed) {
    await markReview(order, eligibility.reason);
    return "needs_review";
  }

  if (!isAutomaticRefundEnabled()) return "auto_refund_disabled";

  if (order.refund_status === "requested") {
    // Atomically claim a stale request for a same-key retry.
    const claimedRetry = await patchOrder(order.order_id, {
      refund_status: "eq.requested",
      refund_key: `eq.${key}`,
      payment_status: "eq.paid",
      topup_status: "eq.failed"
    }, { refund_status: "requesting" });
    if (!claimedRetry.length) return "already_claimed";

    const latest = await getVerifiedSettlement(order, amount);
    const latestReconciliation = await reconcileRefund(order, latest);
    if (latestReconciliation === "confirmed") return "reconciled";
    if (latestReconciliation === "pending") return "refund_pending";
    if (latestReconciliation !== "not_found") {
      await markReview(order, `Retry dibatalkan: ${latestReconciliation}`);
      return "needs_review";
    }
    return submitClaimedRefund(order, amount, key, latest);
  }

  if (order.refund_status === "requesting") {
    // Do not automatically replay a stale in-flight request. Its POST outcome
    // may be unknown; move it to manual review rather than risk a duplicate.
    await markReview(order, "Permintaan lama berstatus requesting dan hasil POST tidak dapat dipastikan; periksa dashboard Midtrans");
    return "needs_review";
  }

  if (order.refund_status !== "not_requested") return "skipped";

  const claimed = await patchOrder(order.order_id, {
    payment_status: "eq.paid",
    topup_status: "eq.failed",
    refund_status: "eq.not_requested"
  }, {
    refund_status: "requesting",
    refund_key: key,
    refund_amount: amount,
    refund_requested_at: new Date().toISOString()
  });
  if (!claimed.length) return "already_claimed";

  let latest;
  try {
    latest = await getVerifiedSettlement(order, amount);
  } catch (error) {
    await markReview(order, `Pemeriksaan ulang sebelum refund gagal: ${error.message}`);
    return "needs_review";
  }

  return submitClaimedRefund(order, amount, key, latest);
}

function safeAuthorizationMatch(actual, expected) {
  const actualBuffer = Buffer.from(String(actual || ""));
  const expectedBuffer = Buffer.from(`Bearer ${expected || ""}`);
  return actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, message: "Method not allowed" });
  }

  const secret = process.env.CRON_SECRET;
  if (!secret || !safeAuthorizationMatch(req.headers.authorization, secret)) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }

  try {
    const orders = await readEligibleOrders();
    const summary = {
      checked: orders.length,
      reconciled: 0,
      refund_submitted: 0,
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
        if (Object.prototype.hasOwnProperty.call(summary, result)) summary[result]++;
        else summary.skipped++;
      } catch (error) {
        summary.errors++;
        console.error("REFUND_WORKER_ORDER_ERROR:", {
          order_id: order.order_id, message: error.message
        });
      }
    }

    console.log("REFUND_WORKER_COMPLETED:", summary);
    return res.status(200).json({
      success: true, message: "Refund worker selesai", ...summary
    });
  } catch (error) {
    console.error("REFUND_WORKER_FATAL:", error.message);
    return res.status(500).json({
      success: false, message: "Refund worker gagal dijalankan"
    });
  }
};
