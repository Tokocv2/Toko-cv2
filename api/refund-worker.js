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
  const mode = String(process.env.MIDTRANS_MODE || "").trim().toLowerCase();

  if (!supabaseUrl || !supabaseKey || !serverKey) {
    throw new Error("Konfigurasi Supabase atau MIDTRANS_WORKER_SERVER_KEY belum lengkap");
  }
  try {
    const parsedSupabaseUrl = new URL(supabaseUrl);
    if (!["https:", "http:"].includes(parsedSupabaseUrl.protocol)) {
      throw new Error("protocol");
    }
  } catch {
    throw new Error("SUPABASE_URL tidak valid");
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

function eligibleOrderQuery(refundStatuses) {
  return new URLSearchParams({
    select: [
      "order_id", "midtrans_transaction_id", "created_at", "selling_price",
      "payment_status", "topup_status", "refund_status", "refund_key",
      "refund_amount", "refund_requested_at"
    ].join(","),
    payment_status: "eq.paid",
    topup_status: "eq.failed",
    refund_status: `in.(${refundStatuses.join(",")})`,
    order: "created_at.asc",
    limit: String(BATCH_SIZE)
  });
}

async function readOrdersByRefundStatus(refundStatuses) {
  const query = eligibleOrderQuery(refundStatuses);
  const response = await supabaseRequest(`orders?${query}`);
  const raw = await response.text();
  if (!response.ok) throw new Error(`Gagal mengambil pesanan: ${raw}`);
  return raw ? JSON.parse(raw) : [];
}

async function readEligibleOrders() {
  // Keep manual-review reconciliation separate from the automatic-refund queue.
  // Rechecking needs_review every Cron run can repeatedly hit the same permanent
  // Midtrans 404. Leave review polling disabled by default; enable it explicitly
  // only when the merchant is ready to reconcile those cases again.
  const automatic = await readOrdersByRefundStatus([
    "not_requested", "requesting", "requested"
  ]);

  const reviewRecheckEnabled =
    String(process.env.MIDTRANS_REVIEW_RECHECK || "").trim().toLowerCase() === "true";

  const review = reviewRecheckEnabled
    ? await readOrdersByRefundStatus(["needs_review"])
    : [];

  return { automatic, review };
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

async function midtransRequest(order, action, body = null, identifier = null) {
  const { baseUrl } = getConfig();
  const requestId = String(identifier || getTransactionId(order)).trim();
  if (!requestId) throw new Error("ID transaksi Midtrans untuk request kosong");
  const response = await fetch(
    `${baseUrl}/v2/${encodeURIComponent(requestId)}/${action}`,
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
  const expectedOrderId = String(order.order_id || "").trim();
  if (!expectedOrderId) throw new Error("order_id kosong di database");
  let data;
  let firstLookupError = null;

  // Midtrans supports order_id or transaction_id for the legacy Get Status API.
  // Try transaction_id first (required for certain BI-SNAP/DANA flows), then
  // fall back to the merchant order_id only when the first lookup is not found.
  try {
    data = await midtransRequest(order, "status", null, expectedId);
    if (String(data.status_code || "") === "404") {
      firstLookupError = new Error(String(data.status_message || "Transaction ID tidak ditemukan"));
      data = null;
    }
  } catch (error) {
    if (Number(error.httpStatus) !== 404) throw error;
    firstLookupError = error;
  }

  if (!data) {
    try {
      data = await midtransRequest(order, "status", null, expectedOrderId);
    } catch (error) {
      if (Number(error.httpStatus) !== 404) throw error;
      throw new Error(`Status Midtrans tidak ditemukan melalui transaction_id maupun order_id: ${JSON.stringify({
        order_id: expectedOrderId,
        expected_transaction_id: expectedId,
        transaction_id_lookup: firstLookupError?.message || null,
        order_id_lookup: error.message
      })}`);
    }
    if (String(data.status_code || "") === "404") {
      throw new Error(`Status Midtrans tidak ditemukan melalui transaction_id maupun order_id: ${JSON.stringify({
        order_id: expectedOrderId,
        expected_transaction_id: expectedId,
        transaction_id_lookup: firstLookupError?.message || null,
        order_id_status_code: data.status_code,
        order_id_status_message: data.status_message || null
      })}`);
    }
  }

  const returnedTransactionId = String(data.transaction_id || "").trim();
  const returnedOrderId = String(data.order_id || "").trim();

  // Keep both identity checks strict regardless of which identifier found it.
  if (String(data.status_code || "") !== "200" && String(data.status_code || "") !== "201") {
    throw new Error(`Status API Midtrans belum sukses: ${JSON.stringify({
      order_id: expectedOrderId,
      status_code: data.status_code || null,
      status_message: data.status_message || null
    })}`);
  }
  if (returnedTransactionId !== expectedId) {
    throw new Error(`Transaction ID respons Midtrans tidak cocok: ${JSON.stringify({
      order_id: expectedOrderId,
      expected_transaction_id: expectedId,
      returned_transaction_id: returnedTransactionId || null,
      returned_order_id: returnedOrderId || null,
      payment_type: data.payment_type || null,
      transaction_status: data.transaction_status || null,
      status_code: data.status_code || null,
      status_message: data.status_message || null
    })}`);
  }
  if (returnedOrderId !== expectedOrderId) {
    throw new Error(`Order ID respons Midtrans tidak cocok: ${JSON.stringify({
      order_id: expectedOrderId,
      expected_transaction_id: expectedId,
      returned_transaction_id: returnedTransactionId,
      returned_order_id: returnedOrderId || null,
      payment_type: data.payment_type || null,
      transaction_status: data.transaction_status || null,
      status_code: data.status_code || null,
      status_message: data.status_message || null
    })}`);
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

function normalizeProvider(value) {
  return String(value || "").toLowerCase().trim().replace(/\s+/g, " ");
}

function getPaymentEligibility(status) {
  const type = normalizeProvider(status.payment_type);
  const settlement = parseMidtransDate(status.settlement_time || status.transaction_time);
  const transactionDate = parseMidtransDate(status.transaction_time);

  if (!settlement || !transactionDate) {
    return { allowed: false, reason: "Waktu settlement/transaksi Midtrans tidak valid" };
  }

  // Midtrans menetapkan sebagian batas berdasarkan tanggal transaksi,
  // sementara e-wallet tertentu dihitung sejak status settlement.
  const withinSettlement = (days) => ageWithin(settlement, days);
  const withinTransaction = (days) => ageWithin(transactionDate, days);
  const minute = jakartaMinutesOfDay(new Date());
  const inShopeeWindow = minute >= 360 && minute <= 1430; // 06:00–23:50 WIB

  // QRIS can be reported as payment_type=qris. Midtrans also documents
  // GoPay transactions fulfilled through QRIS under payment_type=gopay;
  // merchant_cross_reference_id identifies that QRIS flow.
  const gopayQrisFlow =
    type === "gopay" &&
    Boolean(status.merchant_cross_reference_id);

  if (type === "qris" || gopayQrisFlow) {
    const acquirer = normalizeProvider(status.acquirer) ||
      (gopayQrisFlow ? "gopay" : "");
    const issuer = normalizeProvider(status.issuer);
    const bank = normalizeProvider(status.bank);

    if (!acquirer || !issuer) {
      return { allowed: false, reason: "Data acquirer/issuer QRIS belum lengkap; perlu pemeriksaan manual" };
    }

    if (acquirer === "gopay") {
      const days = issuer === "gopay" ? 45 : 7;
      if (!withinSettlement(days)) {
        return { allowed: false, reason: `Batas refund QRIS GoPay ${days} hari telah terlewati` };
      }
      return { allowed: true, paymentType: type, settlementDate: settlement };
    }

    if (acquirer === "airpay shopee" || acquirer === "shopeepay") {
      // Midtrans states QRIS ShopeePay off-us via BCA/BNI/BRI is not refundable.
      const issuerOrBank = `${issuer} ${bank}`;
      if (/(^|\s)(bca|bni|bri)(\s|$)/.test(issuerOrBank) &&
          issuer !== "shopeepay" && issuer !== "airpay shopee") {
        return { allowed: false, reason: "QRIS ShopeePay off-us dari BCA/BNI/BRI tidak didukung refund Midtrans" };
      }

      const onUs = issuer === "shopeepay" || issuer === "airpay shopee";
      const days = onUs ? 365 : 7;
      if (!withinTransaction(days)) {
        return { allowed: false, reason: `Batas refund QRIS ShopeePay ${days} hari telah terlewati` };
      }
      if (!inShopeeWindow) {
        return { allowed: false, reason: "Refund QRIS ShopeePay hanya dapat diajukan pukul 06.00–23.50 WIB" };
      }
      return { allowed: true, paymentType: type, settlementDate: settlement };
    }

    return { allowed: false, reason: `Acquirer QRIS ${acquirer} belum memiliki aturan refund otomatis; perlu pemeriksaan manual` };
  }

  const limits = {
    credit_card: 180, // maximum 6 months from transaction date
    gopay: 180,       // other GoPay/tokenization; deeplink is handled below
    shopeepay: 365,   // JumpApp, from transaction date
    dana: 45,
    ovo: 7,           // regular merchant; 180 days requires OTA approval
    kredivo: 14,
    akulaku: 180      // maximum 6 months from transaction date
  };

  if (!Object.prototype.hasOwnProperty.call(limits, type)) {
    return { allowed: false, reason: `Metode ${type || "tidak diketahui"} tidak didukung Refund API Midtrans; perlu pemeriksaan manual` };
  }

  let days = limits[type];

  if (type === "gopay") {
    const option = String(status.payment_option_type || "").toUpperCase();
    const channel = String(status.channel || "").toUpperCase();
    const flow = `${option} ${channel}`;
    const referenceId = String(status.reference_id || "").toUpperCase();
    // The standard Refund API allows 45 days for GoPay Deeplink and
    // 180 days for tokenization/other GoPay transactions.
    if (flow.includes("DEEPLINK") || referenceId.startsWith("DL-")) days = 45;
  }

  const usesTransactionDate = ["credit_card", "shopeepay", "akulaku"].includes(type);
  const isWithinWindow = usesTransactionDate
    ? withinTransaction(days)
    : withinSettlement(days);

  if (!isWithinWindow) {
    return {
      allowed: false,
      reason: `Batas refund ${type} ${days} hari berdasarkan ${usesTransactionDate ? "tanggal transaksi" : "waktu settlement"} telah terlewati`
    };
  }
  if (type === "shopeepay" && !inShopeeWindow) {
    return { allowed: false, reason: "Refund ShopeePay hanya dapat diajukan pukul 06.00–23.50 WIB" };
  }

  return { allowed: true, paymentType: type, settlementDate: settlement };
}

function validateRefundResponse(data, order, amount, key, expectedStatus) {
  if (String(data.status_code || "") !== "200") {
    throw new Error(`Refund tidak mendapat persetujuan sukses: ${JSON.stringify(data)}`);
  }

  // DANA's documented Refund API response uses transaction_id in order_id.
  // Other flows may return the merchant order_id. Accept only either exact ID.
  const returnedOrderId = String(data.order_id || "");
  if (data.transaction_id != null &&
      String(data.transaction_id) !== getTransactionId(order)) {
    throw new Error("Transaction ID pada respons refund tidak cocok");
  }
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
  const sameKeyEntries = refunds.filter(item => String(item.refund_key || "") === key);

  // A full refund is the only operation this worker is allowed to submit.
  // Any duplicate key, extra refund, malformed amount, or aggregate mismatch
  // must stop automation rather than risk returning more than the order value.
  if (sameKeyEntries.length > 1) return "duplicate_key";
  const refundAmounts = refunds.map(item => Number(item.refund_amount));
  if (refundAmounts.some(value => !Number.isFinite(value) || value <= 0)) {
    return "invalid_refund_history";
  }
  const historyTotal = refundAmounts.reduce((sum, value) => sum + value, 0);
  const reportedTotal = Number(status.refund_amount || 0);
  if (!Number.isFinite(reportedTotal) || reportedTotal < 0) return "invalid_refund_total";

  if (refunds.length && status.refund_amount != null &&
      Math.abs(historyTotal - reportedTotal) > 0.01) {
    return "refund_total_mismatch";
  }

  const sameKey = sameKeyEntries[0];
  if (sameKey) {
    if (Math.abs(Number(sameKey.refund_amount) - amount) > 0.01) return "mismatch";
    if (Math.abs(historyTotal - amount) > 0.01) return "additional_refund_detected";
    if (reportedTotal > 0 && Math.abs(reportedTotal - amount) > 0.01) {
      return "refund_total_mismatch";
    }

    const confirmedAt = sameKey.bank_confirmed_at
      ? parseMidtransDate(sameKey.bank_confirmed_at) : null;
    const createdAt = sameKey.created_at ? parseMidtransDate(sameKey.created_at) : null;
    const requestedAt = order.refund_requested_at || createdAt?.toISOString() || null;

    const confirmed = Boolean(confirmedAt);
    const values = {
      refund_status: confirmed ? "confirmed" : "requested",
      refund_key: key,
      refund_amount: amount,
      ...(requestedAt ? { refund_requested_at: requestedAt } : {}),
      ...(confirmed ? { refund_confirmed_at: confirmedAt.toISOString() } : {})
    };

    const updated = await patchOrder(order.order_id, {
      refund_status: "in.(not_requested,requesting,requested,needs_review)"
    }, values);

    if (!updated.length) return "not_updated";
    return confirmed ? "confirmed" : "pending";
  }

  // Reconcile a refund made manually in Midtrans Dashboard. A missing local
  // refund_key is not enough to identify a refund, so accept only one exact,
  // full-value refund entry whose aggregate equals the order amount.
  const transactionStatus = String(status.transaction_status || "").toLowerCase();
  if (refunds.length === 1 &&
      ["refund", "partial_refund"].includes(transactionStatus)) {
    const manualEntry = refunds[0];
    const entryAmount = Number(manualEntry.refund_amount);
    const fullAmountMatches = Number.isFinite(entryAmount) &&
      Math.abs(entryAmount - amount) <= 0.01 &&
      Math.abs(historyTotal - amount) <= 0.01 &&
      Math.abs(reportedTotal - amount) <= 0.01;

    if (!fullAmountMatches) return "mismatch";

    const confirmedAt = manualEntry.bank_confirmed_at
      ? parseMidtransDate(manualEntry.bank_confirmed_at)
      : null;
    const createdAt = manualEntry.created_at
      ? parseMidtransDate(manualEntry.created_at)
      : null;
    const manualKey = manualEntry.refund_key
      ? String(manualEntry.refund_key)
      : null;

    // If Midtrans has not supplied a confirmation timestamp and no key exists,
    // leave it for manual review rather than treating a request as paid back.
    if (!confirmedAt && !manualKey) return "manual_refund_pending_without_key";

    const values = {
      refund_status: confirmedAt ? "confirmed" : "requested",
      refund_key: manualKey,
      refund_amount: amount,
      ...(createdAt ? { refund_requested_at: createdAt.toISOString() } : {}),
      ...(confirmedAt ? { refund_confirmed_at: confirmedAt.toISOString() } : {})
    };
    const updated = await patchOrder(order.order_id, {
      refund_status: "in.(not_requested,requesting,requested,needs_review)"
    }, values);
    if (!updated.length) return "not_updated";
    return confirmedAt ? "confirmed" : "pending";
  }

  if (refunds.length || reportedTotal > 0 ||
      ["refund", "partial_refund"].includes(transactionStatus)) {
    return "mismatch";
  }
  return "not_found";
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
  return process.env.MIDTRANS_AUTO_REFUND === "true";
}

function isRetryableRefundError(error) {
  const status = Number(error?.httpStatus || 0);
  const message = String(error?.message || "").toLowerCase();

  // These responses can represent an accepted/duplicate request or a
  // temporary condition. Any retry must retain the exact same refund_key.
  if ([408, 409, 429].includes(status) || status >= 500 || status === 0) {
    return true;
  }
  if (/insufficient.{0,30}(fund|balance)|(fund|balance).{0,30}insufficient/.test(message)) {
    return true;
  }
  return false;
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
      if (result !== "not_found") {
        await markReview(order, `Hasil pemeriksaan setelah error tidak aman: ${result}`);
        return "needs_review";
      }
      if (result === "not_found") {
        if (!isRetryableRefundError(error)) {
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
  if (afterResult !== "not_found") {
    await markReview(order, `Rekonsiliasi setelah pengiriman perlu pemeriksaan: ${afterResult}`);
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
    // Identity mismatches are also quarantined so a bad stored transaction ID
    // does not generate the same cron error forever or risk refunding another order.
    if (
      order.refund_status === "requesting" ||
      /transaction id respons midtrans tidak cocok|order id respons midtrans tidak cocok|status midtrans tidak ditemukan/i.test(String(error.message || ""))
    ) {
      await markReview(order, `Pemeriksaan identitas/status Midtrans gagal: ${error.message}`);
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
  if (reconciliation !== "not_found") {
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

async function processNeedsReviewOrder(order) {
  // needs_review is reconciliation-only: this path must never submit a refund.
  if (order.payment_status !== "paid" || order.topup_status !== "failed") {
    return "skipped";
  }

  let amount;
  try {
    amount = getRefundAmount(order);
  } catch (error) {
    console.error("REFUND_REVIEW_INVALID_ORDER:", {
      order_id: order.order_id,
      message: error.message
    });
    return "needs_review";
  }

  const status = await midtransStatus(order);
  if (Number(status.gross_amount) !== amount) {
    console.error("REFUND_REVIEW_AMOUNT_MISMATCH:", { order_id: order.order_id });
    return "needs_review";
  }

  const result = await reconcileRefund(order, status);
  if (result === "confirmed") return "reconciled";
  if (result === "pending") return "refund_pending";

  // A review case is never automatically re-submitted, even if no refund is
  // visible yet. The owner must resolve the reason before any new request.
  if (result !== "not_found") {
    console.warn("REFUND_REVIEW_STILL_REQUIRED:", {
      order_id: order.order_id,
      reason: result
    });
  }
  return "needs_review";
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
    const { automatic, review } = await readEligibleOrders();
    const reviewRecheckEnabled =
      String(process.env.MIDTRANS_REVIEW_RECHECK || "").trim().toLowerCase() === "true";

    const summary = {
      checked: automatic.length + review.length,
      review_checked: review.length,
      review_recheck_enabled: reviewRecheckEnabled,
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

    for (const order of automatic) {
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

    for (const order of review) {
      try {
        const result = await processNeedsReviewOrder(order);
        if (Object.prototype.hasOwnProperty.call(summary, result)) summary[result]++;
        else summary.skipped++;
      } catch (error) {
        summary.errors++;
        console.error("REFUND_WORKER_REVIEW_ORDER_ERROR:", {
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
