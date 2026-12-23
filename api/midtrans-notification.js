const crypto = require("node:crypto");
const sendDigiflazz = require("../lib/digiflazz");

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? "").trim().toLowerCase());
  const y = Buffer.from(String(b ?? "").trim().toLowerCase());

  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parsePayload(req) {
  let body = req.body;

  if (Buffer.isBuffer(body)) {
    if (body.byteLength > 1024 * 1024) {
      throw new Error("Body notifikasi melebihi batas 1 MB");
    }
    body = body.toString("utf8");
  }

  if (typeof body === "string" && Buffer.byteLength(body, "utf8") > 1024 * 1024) {
    throw new Error("Body notifikasi melebihi batas 1 MB");
  }

  if (
    body &&
    typeof body === "object" &&
    !Buffer.isBuffer(body) &&
    Buffer.byteLength(JSON.stringify(body), "utf8") > 1024 * 1024
  ) {
    throw new Error("Body notifikasi melebihi batas 1 MB");
  }

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw new Error("Body notifikasi bukan JSON yang valid");
    }
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Body notifikasi kosong atau tidak valid");
  }

  return body;
}

function getConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;

  const serverKey = String(
    process.env.MIDTRANS_SERVER_KEY || ""
  ).trim();

  const signatureKey = String(
    process.env.MIDTRANS_SIGNATURE_KEY || ""
  ).trim();

  const mode = String(
    process.env.MIDTRANS_MODE || ""
  ).trim().toLowerCase();

  if (!url || !key) {
    throw new Error("Konfigurasi Supabase belum lengkap");
  }

  if (!serverKey) {
    throw new Error("MIDTRANS_SERVER_KEY belum tersedia");
  }

  if (!signatureKey) {
    throw new Error("MIDTRANS_SIGNATURE_KEY belum tersedia");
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
    url: url.replace(/\/+$/, ""),
    key,
    serverKey,
    signatureKey,
    baseUrl
  };
}

async function supabaseRequest(path, options = {}) {
  const { url, key } = getConfig();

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
    select: "order_id,sku,customer_no,selling_price,payment_status,topup_status,refund_status,refund_key,refund_amount,refund_requested_at,midtrans_transaction_id",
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

/**
 * Refund policy:
 * - Webhook Midtrans tidak mengirim permintaan refund langsung.
 * - Semua refund dikelola oleh api/refund-worker.js agar satu tempat
 *   menerapkan aturan kelayakan, batas waktu, rekonsiliasi, dan proteksi
 *   metode pembayaran (misalnya GoPay manual).
 * - Worker hanya dapat memproses pesanan paid + topup failed.
 */
async function processRefund(orderId) {
  const order = await readOrder(orderId);

  if (!order) {
    return { refund_status: "not_found" };
  }

  if (
    order.payment_status !== "paid" ||
    order.topup_status !== "failed"
  ) {
    return {
      refund_status: order.refund_status || "not_requested",
      message: "Refund menunggu pembayaran paid dan top-up failed"
    };
  }

  // Pastikan pesanan dengan status refund kosong tetap masuk antrean worker.
  if (!order.refund_status) {
    await updateOrder(
      `orders?order_id=eq.${encodeURIComponent(orderId)}` +
        "&payment_status=eq.paid" +
        "&topup_status=eq.failed" +
        "&refund_status=is.null",
      { refund_status: "not_requested" }
    );
  }

  const latest = await readOrder(orderId);

  return {
    refund_status: latest?.refund_status || "not_requested",
    refund_delegated: true,
    message:
      "Refund diserahkan ke api/refund-worker.js untuk pemeriksaan kelayakan dan rekonsiliasi"
  };
}

function isPaymentSuccessful(payload) {
  const status = String(
    payload.transaction_status || ""
  ).trim().toLowerCase();

  const fraud = String(
    payload.fraud_status || ""
  ).trim().toLowerCase();

  const paymentType = String(
    payload.payment_type || ""
  ).trim().toLowerCase();

  // Midtrans Core API: settlement menandakan pembayaran berhasil.
  // capture hanya diproses untuk kartu. fraud_status tidak selalu
  // dikirim untuk metode berisiko rendah; jika dikirim, wajib accept.
  const fraudIsAcceptable = !fraud || fraud === "accept";
  const successfulStatus =
    status === "settlement" ||
    (status === "capture" && paymentType === "credit_card");

  return String(payload.status_code) === "200" &&
    successfulStatus &&
    fraudIsAcceptable;
}

async function setPaymentPaid(orderId, transactionId) {
  await updateOrder(
    `orders?order_id=eq.${encodeURIComponent(orderId)}` +
      "&payment_status=in.(pending,failed)",
    {
      payment_status: "paid",
      midtrans_transaction_id: transactionId || null
    }
  );

  return await readOrder(orderId);
}

async function handlePaymentNotification(payload) {
  const orderId = String(payload.order_id || "");

  if (!orderId || orderId.length > 200) {
    throw new Error("Order ID tidak valid");
  }

  let order = await readOrder(orderId);

  if (!order) {
    return {
      ignored: true,
      reason: "Pesanan tidak ditemukan"
    };
  }

  const gross = Number(payload.gross_amount);
  const sellingPrice = Number(order.selling_price);

  if (!Number.isSafeInteger(sellingPrice) || gross !== sellingPrice) {
    console.error("MIDTRANS_AMOUNT_MISMATCH:", {
      orderId,
      gross,
      sellingPrice
    });

    return {
      ignored: true,
      reason: "Nominal pembayaran tidak cocok"
    };
  }

  const status = String(
    payload.transaction_status || ""
  ).toLowerCase();

  if (isPaymentSuccessful(payload)) {
    // PENGAMAN SEMENTARA TOKOCV2:
    // Notifikasi pembayaran sukses dari Midtrans Sandbox diabaikan.
    // Payment tidak ditandai paid dan Digiflazz tidak akan dipanggil.
    // Hapus pengaman ini hanya setelah Midtrans Production resmi aktif
    // dan Production API Key resmi sudah dipasang serta diverifikasi.
    const currentMidtransMode = String(
      process.env.MIDTRANS_MODE || ""
    ).trim().toLowerCase();

    if (!["production", "prod"].includes(currentMidtransMode)) {
      console.warn("MIDTRANS_SANDBOX_SUCCESS_BLOCKED:", {
        orderId,
        mode: currentMidtransMode || "not_set"
      });

      return {
        ignored: true,
        payment_status: order.payment_status,
        topup_status: order.topup_status,
        reason: "Pembayaran sukses hanya diproses saat MIDTRANS_MODE=production"
      };
    }

    order = await setPaymentPaid(
      orderId,
      payload.transaction_id
    );

    if (!order) {
      return {
        ignored: true,
        reason: "Pesanan tidak ditemukan"
      };
    }

    if (order.topup_status === "failed") {
      const refund = await processRefund(orderId);

      return {
        processed: true,
        payment_status: "paid",
        topup_status: "failed",
        ...refund
      };
    }

    if (order.topup_status === "pending") {
      const claimed = await updateOrder(
        `orders?order_id=eq.${encodeURIComponent(orderId)}` +
          "&payment_status=eq.paid" +
          "&topup_status=eq.pending",
        {
          topup_status: "processing"
        }
      );

      if (claimed.length) {
        try {
          const result = await sendDigiflazz({
            order_id: orderId,
            sku: order.sku,
            customer_no: order.customer_no
          });

          const returnedRef = result.ref_id == null
            ? orderId
            : String(result.ref_id);

          if (
            returnedRef !== orderId ||
            String(result.buyer_sku_code || order.sku) !==
              String(order.sku) ||
            String(result.customer_no || order.customer_no) !==
              String(order.customer_no)
          ) {
            await updateOrder(
              `orders?order_id=eq.${encodeURIComponent(orderId)}` +
                "&topup_status=eq.processing",
              {
                topup_status: "needs_review"
              }
            );

            return {
              processed: true,
              topup_status: "needs_review"
            };
          }

          const resultStatus = String(
            result.status || ""
          ).trim().toLowerCase();

          if (resultStatus === "sukses") {
            await updateOrder(
              `orders?order_id=eq.${encodeURIComponent(orderId)}` +
                "&topup_status=eq.processing",
              {
                topup_status: "success"
              }
            );

            return {
              processed: true,
              topup_status: "success"
            };
          }

          if (resultStatus === "gagal") {
            await updateOrder(
              `orders?order_id=eq.${encodeURIComponent(orderId)}` +
                "&topup_status=eq.processing",
              {
                topup_status: "failed"
              }
            );

            const refund = await processRefund(orderId);

            return {
              processed: true,
              topup_status: "failed",
              ...refund
            };
          }

          return {
            processed: true,
            topup_status: "processing",
            waiting_for_digiflazz_webhook: true
          };
        } catch (error) {
          console.error("DIGIFLAZZ_RESULT_UNCERTAIN:", {
            orderId,
            error: error.message
          });

          return {
            processed: true,
            topup_status: "processing",
            uncertain: true
          };
        }
      }
    }

    return {
      processed: true,
      payment_status: "paid",
      topup_status: order.topup_status,
      message:
        "Pembayaran tercatat; top-up sudah diproses atau sedang menunggu hasil Digiflazz"
    };
  }

  if (["expire", "cancel", "deny"].includes(status)) {
    await updateOrder(
      `orders?order_id=eq.${encodeURIComponent(orderId)}` +
        "&payment_status=eq.pending",
      {
        payment_status: "failed"
      }
    );

    return {
      processed: true,
      payment_status: status
    };
  }

  if (status === "refund" || status === "partial_refund") {
    // Notifikasi refund bukan bukti pembayaran baru berhasil.
    // Jangan mengubah payment_status menjadi paid dari event refund.
    // Jika pesanan memang sudah paid + topup failed, worker akan
    // merekonsiliasi status refund berdasarkan data transaksi Midtrans.
    const refund = await processRefund(orderId);

    return {
      processed: true,
      payment_status: order.payment_status,
      midtrans_transaction_status: status,
      ...refund
    };
  }

  return {
    processed: true,
    payment_status: status || "unknown"
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  try {
    const payload = parsePayload(req);
    const { signatureKey } = getConfig();

    const orderId = String(payload.order_id || "").trim();
    const statusCode = String(payload.status_code || "").trim();
    const grossAmount = String(payload.gross_amount ?? "").trim();
    const receivedSignature = String(
      payload.signature_key || ""
    ).trim();

    if (!orderId || !statusCode || !grossAmount || !receivedSignature) {
      console.error("MIDTRANS_NOTIFICATION_INVALID_FIELDS:", {
        has_order_id: Boolean(orderId),
        has_status_code: Boolean(statusCode),
        has_gross_amount: Boolean(grossAmount),
        has_signature: Boolean(receivedSignature)
      });

      return res.status(400).json({
        success: false,
        message: "Data notifikasi Midtrans tidak lengkap"
      });
    }

    const expectedSignature = crypto
      .createHash("sha512")
      .update(
        orderId + statusCode + grossAmount + signatureKey,
        "utf8"
      )
      .digest("hex");

    if (!safeEqual(expectedSignature, receivedSignature)) {
      console.error("MIDTRANS_SIGNATURE_MISMATCH:", {
        order_id: orderId,
        status_code: statusCode,
        gross_amount: grossAmount,
        has_signature: true,
        signature_length: receivedSignature.length,
        expected_signature_length: expectedSignature.length,
        mode: String(process.env.MIDTRANS_MODE || "").toLowerCase()
      });

      return res.status(401).json({
        success: false,
        message: "Signature Midtrans tidak valid"
      });
    }

    const result = await handlePaymentNotification(payload);

    return res.status(200).json({
      success: true,
      ...result
    });
  } catch (error) {
    console.error("MIDTRANS_NOTIFICATION_ERROR:", error.message);

    return res.status(500).json({
      success: false,
      message: "Gagal memproses notifikasi Midtrans"
    });
  }
};
