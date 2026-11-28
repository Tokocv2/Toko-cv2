
const crypto = require("node:crypto");

const BATCH_SIZE = 20;
const IN_FLIGHT_GRACE_MS = 2 * 60 * 1000;
const MAX_REFUND_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

  return data;
}

async function sendRefund(order, amount, key) {
  const data = await midtransRequest(order, "refund", {
    refund_key: key,
    amount,
    reason: "Top-up Digiflazz gagal"
  });

  if (
    data.status_code &&
    !["200", "201", "202"].includes(String(data.status_code))
  ) {
    throw new Error(`Midtrans menolak refund: ${JSON.stringify(data)}`);
  }

  if (
    data.transaction_id &&
    String(data.transaction_id) !== getTransactionId(order)
  ) {
    throw new Error("Transaction ID pada respons refund tidak cocok");
  }

  if (
    data.order_id &&
    String(data.order_id) !== String(order.order_id)
  ) {
    throw new Error("Order ID pada respons refund tidak cocok");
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

  const found = refunds.find(item =>
    String(item.refund_key || "") === key &&
    Number(item.refund_amount) === amount
  );

  if (!found) return "not_found";

  const confirmedAt = found.bank_confirmed_at
    ? new Date(found.bank_confirmed_at)
    : null;

  const confirmed =
    confirmedAt && !Number.isNaN(confirmedAt.getTime());

  const values = confirmed
    ? {
        refund_status: "confirmed",
        refund_key: key,
        refund_amount: amount,
        refund_confirmed_at: confirmedAt.toISOString()
      }
    : {
        refund_status: "requested",
        refund_key: key,
        refund_amount: amount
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
      refund_status: "eq.requesting",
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
    throw new Error("Nominal refund tidak cocok");
  }

  return amount;
}

async function processOrder(order) {
  const orderId = String(order.order_id);
  const amount = getRefundAmount(order);
  const key = order.refund_key || makeRefundKey(orderId);

  if (
    order.payment_status !== "paid" ||
    order.topup_status !== "failed"
  ) {
    return "skipped";
  }

  const existingRequest =
    ["requesting", "requested"].includes(order.refund_status);

  const requestAge = existingRequest
    ? getRequestAge(order)
    : null;

  if (existingRequest && requestAge === null) {
    await markReview(order, "Waktu permintaan refund kosong atau tidak valid");
    return "needs_review";
  }

  if (existingRequest && requestAge > MAX_REFUND_AGE_MS) {
    await markReview(order, "Refund tertahan lebih dari 7 hari");
    return "needs_review";
  }

  if (
    order.refund_status === "requesting" &&
    requestAge < IN_FLIGHT_GRACE_MS
  ) {
    return "in_flight";
  }

  const status = await midtransStatus(order);

  if (Number(status.gross_amount) !== amount) {
    await markReview(order, "Nominal pembayaran Midtrans tidak cocok");
    return "needs_review";
  }

  const reconciliation = await reconcileRefund(order, status);

  if (reconciliation === "confirmed") return "reconciled";
  if (reconciliation === "pending") return "refund_pending";
  if (reconciliation === "not_updated") return "needs_review";

  const refundAmount = Number(status.refund_amount || 0);
  const transactionStatus = String(
    status.transaction_status || ""
  ).toLowerCase();

  if (
    refundAmount > 0 ||
    transactionStatus === "refund" ||
    transactionStatus === "partial_refund"
  ) {
    await markReview(
      order,
      "Refund ditemukan tetapi refund_key atau nominal tidak cocok"
    );

    return "needs_review";
  }

  if (transactionStatus !== "settlement") {
    return "waiting_payment";
  }

  if (existingRequest) {
    return "refund_unconfirmed";
  }

  // Refund otomatis tetap nonaktif kecuali diaktifkan secara eksplisit.
  if (process.env.MIDTRANS_AUTO_REFUND !== "true") {
    return "auto_refund_disabled";
  }

  if (order.refund_status !== "not_requested") {
    return "skipped";
  }

  // Klaim atomik sebelum pengiriman.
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

  // Pemeriksaan ulang sebelum pengiriman.
  const latestStatus = await midtransStatus(order);

  if (
    Number(latestStatus.gross_amount) !== amount ||
    String(latestStatus.transaction_status || "").toLowerCase() !==
      "settlement"
  ) {
    await markReview(
      order,
      "Status atau nominal transaksi berubah sebelum refund"
    );

    return "needs_review";
  }

  const latestReconciliation =
    await reconcileRefund(order, latestStatus);

  if (latestReconciliation === "confirmed") return "reconciled";
  if (latestReconciliation === "pending") return "refund_pending";
  if (latestReconciliation === "not_updated") return "needs_review";

  if (Number(latestStatus.refund_amount || 0) > 0) {
    await markReview(order, "Refund lain terdeteksi sebelum pengiriman");
    return "needs_review";
  }

  try {
    // Hanya satu kali pengiriman. Jangan retry otomatis setelah timeout.
    await sendRefund(order, amount, key);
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
    } catch (checkError) {
      console.error("REFUND_WORKER_RECHECK_ERROR:", {
        order_id: orderId,
        message: checkError.message
      });
    }

    return "refund_unconfirmed";
  }

  // Midtrans menerima permintaan. Simpan status sebelum pemeriksaan berikutnya.
  const saved = await markRefundRequested(order, key, amount);

  if (!saved) {
    return "refund_unconfirmed";
  }

  // Periksa hasil terbaru dari Midtrans.
  const after = await midtransStatus(order);
  const afterResult = await reconcileRefund(order, after);

  if (afterResult === "confirmed") return "reconciled";
  if (afterResult === "pending") return "refund_pending";
  if (afterResult === "not_updated") return "refund_unconfirmed";

  // Permintaan diterima Midtrans dan tersimpan, tetapi belum muncul pada status.
  return "refund_submitted";
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization || "";

  if (!secret || authorization !== `Bearer ${secret}`) {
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
        
