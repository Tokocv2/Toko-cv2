import crypto from "node:crypto";

export const config = {
  api: {
    bodyParser: false
  }
};

const MAX_BODY_SIZE = 1 * 1024 * 1024;

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SECRET_KEY || "").trim();

  if (!url || !key) {
    throw new Error("Konfigurasi Supabase belum lengkap");
  }

  return { url: url.replace(/\/+$/, ""), key };
}

async function supabaseRequest(path, options = {}) {
  const { url, key } = getSupabaseConfig();

  return fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...options.headers
    },
    signal: options.signal || AbortSignal.timeout(15000)
  });
}

async function readOrder(orderId) {
  const query = new URLSearchParams({
    order_id: `eq.${orderId}`,
    select: "order_id,sku,customer_no,payment_status,topup_status,refund_status",
    limit: "1"
  });

  const response = await supabaseRequest(`orders?${query}`);
  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Gagal membaca pesanan: ${body}`);
  }

  const rows = body ? JSON.parse(body) : [];
  return rows[0] || null;
}

async function updateOrder(path, values) {
  const response = await supabaseRequest(path, {
    method: "PATCH",
    headers: {
      Prefer: "return=representation"
    },
    body: JSON.stringify(values)
  });

  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Gagal memperbarui pesanan: ${body}`);
  }

  return body ? JSON.parse(body) : [];
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;

    if (size > MAX_BODY_SIZE) {
      const error = new Error("Ukuran request terlalu besar");
      error.statusCode = 413;
      throw error;
    }

    chunks.push(buffer);
  }

  return Buffer.concat(chunks, size);
}

function isRefundClaimed(refundStatus) {
  return ![null, undefined, "", "not_requested"].includes(refundStatus);
}

async function handleSuccess(orderId, order) {
  let rows = [];

  if (["processing", "pending", "retrying"].includes(order.topup_status)) {
    rows = await updateOrder(
      `orders?order_id=eq.${encodeURIComponent(orderId)}` +
        "&payment_status=eq.paid" +
        "&topup_status=in.(processing,pending,retrying)",
      { topup_status: "success" }
    );
  } else if (order.topup_status === "failed") {
    // Late success is recoverable only while no refund process has claimed
    // the order. This conditional PATCH races safely with the refund worker:
    // whichever claims/updates the row first determines the valid transition.
    if (isRefundClaimed(order.refund_status)) {
      console.error("DIGIFLAZZ_LATE_SUCCESS_AFTER_REFUND_CLAIM:", {
        orderId,
        refundStatus: order.refund_status
      });

      return {
        message: "Top-up sukses datang setelah refund diklaim; perlu pemeriksaan manual",
        order_id: orderId,
        topup_status: "failed",
        refund_status: order.refund_status || null,
        manual_review: true
      };
    }

    rows = await updateOrder(
      `orders?order_id=eq.${encodeURIComponent(orderId)}` +
        "&payment_status=eq.paid" +
        "&topup_status=eq.failed" +
        "&or=(refund_status.is.null,refund_status.eq.not_requested)",
      { topup_status: "success" }
    );
  }

  if (!rows.length) {
    const latest = await readOrder(orderId);

    return {
      message: latest?.topup_status === "success"
        ? "Top-up sudah tercatat sukses"
        : "Status tidak diubah; perlu pemeriksaan jika status tidak sesuai",
      order_id: orderId,
      topup_status: latest?.topup_status || "unknown",
      refund_status: latest?.refund_status || null,
      updated_rows: 0
    };
  }

  return {
    message: "Top-up berhasil diperbarui",
    order_id: orderId,
    topup_status: "success",
    updated_rows: rows.length
  };
}

async function handleFailure(orderId, order) {
  // A late failure must never overwrite a recorded success.
  const failedRows = await updateOrder(
    `orders?order_id=eq.${encodeURIComponent(orderId)}` +
      "&payment_status=eq.paid" +
      "&topup_status=in.(processing,pending,retrying)",
    { topup_status: "failed" }
  );

  const latest = await readOrder(orderId);

  if (!latest) {
    return {
      message: "Pesanan tidak ditemukan",
      order_id: orderId
    };
  }

  if (latest.topup_status === "success") {
    return {
      message: "Top-up sudah sukses; webhook gagal diabaikan",
      order_id: orderId,
      topup_status: "success"
    };
  }

  if (latest.topup_status !== "failed") {
    return {
      message: "Status top-up tidak dapat diubah; perlu pemeriksaan",
      order_id: orderId,
      topup_status: latest.topup_status || "unknown"
    };
  }

  // Keep the refund worker's expected queue state discoverable.
  // Do not call Midtrans refund APIs from this webhook. The refund worker
  // alone applies eligibility rules, payment-method restrictions, age
  // windows, idempotency, and Midtrans reconciliation.
  if (
    latest.payment_status === "paid" &&
    (latest.refund_status === null || latest.refund_status === undefined || latest.refund_status === "")
  ) {
    await updateOrder(
      `orders?order_id=eq.${encodeURIComponent(orderId)}` +
        "&payment_status=eq.paid" +
        "&topup_status=eq.failed" +
        "&refund_status=is.null",
      { refund_status: "not_requested" }
    );
  }

  const finalOrder = await readOrder(orderId);

  return {
    success: true,
    order_id: orderId,
    topup_status: "failed",
    updated_rows: failedRows.length,
    refund_status: finalOrder?.refund_status || null,
    refund_worker_pending:
      finalOrder?.payment_status === "paid" &&
      ["not_requested", "requesting", "requested"].includes(finalOrder?.refund_status),
    message: failedRows.length
      ? "Kegagalan top-up tersimpan; refund ditangani oleh refund-worker sesuai aturan kelayakan"
      : "Webhook gagal duplikat/tidak mengubah status; refund tidak dipicu ulang"
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  try {
    const contentLength = Number(req.headers["content-length"]);

    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_SIZE) {
      return res.status(413).json({
        success: false,
        message: "Ukuran request terlalu besar"
      });
    }

    const raw = await readRawBody(req);

    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({
        success: false,
        message: "JSON tidak valid"
      });
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return res.status(400).json({
        success: false,
        message: "Payload webhook tidak valid"
      });
    }

    const secret = String(process.env.DIGIFLAZZ_WEBHOOK_SECRET || "");

    if (!secret) {
      throw new Error("DIGIFLAZZ_WEBHOOK_SECRET belum tersedia");
    }

    // Digiflazz webhook ping uses its own nested secret.
    if (payload.sed && payload.hook_id && payload.hook) {
      if (!safeEqual(payload.hook.secret || "", secret)) {
        return res.status(401).json({
          success: false,
          message: "Ping secret tidak valid"
        });
      }

      return res.status(200).json({
        success: true,
        message: "Webhook ping diterima"
      });
    }

    const signature = String(req.headers["x-hub-signature"] || "");
    const expected =
      "sha1=" +
      crypto
        .createHmac("sha1", secret)
        .update(raw)
        .digest("hex");

    if (!safeEqual(signature, expected)) {
      return res.status(401).json({
        success: false,
        message: "Signature tidak valid"
      });
    }

    const data = payload.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return res.status(400).json({
        success: false,
        message: "Data transaksi webhook tidak valid"
      });
    }

    const orderId = typeof data.ref_id === "string" ? data.ref_id.trim() : "";
    const status = String(data.status || "").trim().toLowerCase();

    if (!orderId || orderId.length > 200) {
      return res.status(400).json({
        success: false,
        message: "Ref ID tidak valid"
      });
    }

    if (!["sukses", "gagal"].includes(status)) {
      return res.status(200).json({
        success: true,
        message: "Status transaksi belum final"
      });
    }

    const order = await readOrder(orderId);

    if (!order) {
      return res.status(200).json({
        success: true,
        message: "Pesanan tidak ditemukan; diabaikan"
      });
    }

    if (
      String(data.buyer_sku_code || "") !== String(order.sku || "") ||
      String(data.customer_no || "") !== String(order.customer_no || "")
    ) {
      console.error("DIGIFLAZZ_WEBHOOK_ORDER_MISMATCH:", { orderId });

      return res.status(200).json({
        success: true,
        message: "Data webhook tidak cocok dengan pesanan; diabaikan"
      });
    }

    if (status === "sukses") {
      const result = await handleSuccess(orderId, order);
      return res.status(200).json({
        success: true,
        ...result
      });
    }

    const result = await handleFailure(orderId, order);
    return res.status(200).json(result);
  } catch (error) {
    console.error("DIGIFLAZZ_WEBHOOK_ERROR:", error.message);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode === 413
        ? "Ukuran request terlalu besar"
        : "Gagal memproses webhook"
    });
  }
}
