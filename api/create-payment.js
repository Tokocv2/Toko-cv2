import crypto from "node:crypto";
import https from "node:https";

const MAX_RESPONSE_SIZE = 1024 * 1024;

function safeEqual(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  return (
    first.length === second.length &&
    crypto.timingSafeEqual(first, second)
  );
}

// Membatasi ukuran respons JSON dari layanan eksternal/internal.
async function readJsonLimited(response, label) {
  const contentLength = Number(response.headers.get("content-length"));

  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_SIZE) {
    throw new Error(`${label}: respons terlalu besar`);
  }

  if (!response.body) {
    throw new Error(`${label}: respons kosong`);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_SIZE) {
        await reader.cancel();
        throw new Error(`${label}: respons terlalu besar`);
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
  } catch {
    throw new Error(`${label}: JSON tidak valid`);
  }
}

// CEK SALDO DIGIFLAZZ MELALUI PROXY NODE4
// Hanya digunakan oleh create-payment.js.
// Tidak mengubah api/cek-saldo.js atau lib/digiflazz.js.
async function checkDigiflazzDeposit() {
  const username = process.env.DIGIFLAZZ_USERNAME;
  const apiKey = process.env.DIGIFLAZZ_PROD_KEY;
  const proxyUrl = process.env.DIGIFLAZZ_PROXY_URL;

  if (!username || !apiKey || !proxyUrl) {
    throw new Error("Konfigurasi Digiflazz belum lengkap");
  }

  const parsedProxy = new URL(proxyUrl);

  if (
    !["http:", "https:"].includes(parsedProxy.protocol) ||
    !parsedProxy.hostname
  ) {
    throw new Error("URL proxy Digiflazz tidak valid");
  }

  // proxyEnv pada https.Agent tersedia mulai Node.js 24.5.0.
  // Gagal secara tertutup jika runtime lebih lama agar request tidak bocor direct.
  const [nodeMajor, nodeMinor] = process.versions.node
    .split(".")
    .map(Number);

  if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 5)) {
    throw new Error("Runtime Node.js minimal 24.5 diperlukan untuk proxy Digiflazz");
  }

  const agent = new https.Agent({
    proxyEnv: {
      HTTPS_PROXY: proxyUrl
    }
  });

  try {
    const sign = crypto
      .createHash("md5")
      .update(username + apiKey + "depo")
      .digest("hex");

    const body = JSON.stringify({
      cmd: "deposit",
      username,
      sign
    });

    const result = await new Promise((resolve, reject) => {
      const request = https.request(
        "https://api.digiflazz.com/v1/cek-saldo",
        {
          method: "POST",
          agent,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body)
          }
        },
        (response) => {
          const chunks = [];
          let totalBytes = 0;
          let tooLarge = false;

          response.on("data", (chunk) => {
            if (tooLarge) return;

            const buffer = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk);

            totalBytes += buffer.byteLength;

            if (totalBytes > MAX_RESPONSE_SIZE) {
              tooLarge = true;
              chunks.length = 0;
              response.destroy(
                new Error("Respons Digiflazz terlalu besar")
              );
              return;
            }

            chunks.push(buffer);
          });

          response.on("end", () => {
            if (tooLarge) return;

            try {
              const responseText = Buffer
                .concat(chunks, totalBytes)
                .toString("utf8");

              resolve({
                statusCode: response.statusCode,
                data: JSON.parse(responseText)
              });
            } catch {
              reject(
                new Error("Respons saldo Digiflazz bukan JSON valid")
              );
            }
          });

          response.on("error", reject);
        }
      );

      request.setTimeout(30000, () => {
        request.destroy(
          new Error("Pengecekan saldo Digiflazz timeout")
        );
      });

      request.on("error", reject);
      request.write(body);
      request.end();
    });

    if (
      !Number.isInteger(result.statusCode) ||
      result.statusCode < 200 ||
      result.statusCode >= 300
    ) {
      throw new Error("Permintaan saldo Digiflazz gagal");
    }

    // VALIDASI TIPE DATA SALDO ASLI
    const rawDeposit = result.data?.data?.deposit;

    const validNumber =
      typeof rawDeposit === "number" &&
      Number.isSafeInteger(rawDeposit);

    const validNumericString =
      typeof rawDeposit === "string" &&
      /^\d+$/.test(rawDeposit) &&
      Number.isSafeInteger(Number(rawDeposit));

    if (!validNumber && !validNumericString) {
      throw new Error("Nominal saldo Digiflazz tidak valid");
    }

    const deposit = Number(rawDeposit);

    if (deposit < 0) {
      throw new Error("Nominal saldo Digiflazz tidak valid");
    }

    return deposit;
  } finally {
    agent.destroy();
  }
}

export default async function handler(req, res) {
  const {
    SUPABASE_URL,
    SUPABASE_SECRET_KEY,
    MIDTRANS_MODE = "sandbox",
    MIDTRANS_SERVER_KEY
  } = process.env;

  const mode = String(MIDTRANS_MODE).trim().toLowerCase();
  const serverKey = String(MIDTRANS_SERVER_KEY || "").trim();

  // Daftar metode yang mempunyai alur Core API (bukan Snap Preferences).
  if (req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      // Daftar channel yang sudah memiliki pemetaan pada handler POST ini.
      // "supported" bukan klaim bahwa channel sudah diaktifkan Midtrans untuk merchant.
      // Aktivasi aktual dikonfirmasi oleh hasil POST /v2/charge dari Midtrans.
      payment_channels: [
        {name:"other_qris",supported:true},
        {name:"gopay",supported:true},
        {name:"shopeepay",supported:true},
        {name:"bca_va",supported:true},
        {name:"bni_va",supported:true},
        {name:"bri_va",supported:true},
        {name:"permata_va",supported:true},
        {name:"cimb_va",supported:true},
        {name:"danamon_va",supported:true},
        {name:"bsi_va",supported:true},
        {name:"echannel",supported:true},
        {name:"indomaret",supported:true},
        {name:"alfamart",supported:true}
      ]
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ success: false, message: "Method not allowed" });
  }

  if (!["sandbox", "production"].includes(mode)) {
    return res.status(500).json({
      success: false,
      message: "MIDTRANS_MODE harus sandbox atau production"
    });
  }

  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !serverKey) {
    return res.status(500).json({
      success: false,
      message: "Environment Variables belum lengkap"
    });
  }

  const keyValid =
    mode === "sandbox"
      ? serverKey.startsWith("SB-Mid-server-")
      : serverKey.startsWith("Mid-server-");

  if (!keyValid) {
    return res.status(500).json({
      success: false,
      message: "Server Key tidak sesuai dengan mode Midtrans"
    });
  }

  if (
    !req.body ||
    typeof req.body !== "object" ||
    Array.isArray(req.body)
  ) {
    return res.status(400).json({
      success: false,
      message: "Format data pembayaran tidak valid"
    });
  }

  const {
    order_id,
    sku,
    customer_no,
    guest_access_token,
    payment_method
  } = req.body;

  if (
    typeof order_id !== "string" ||
    typeof sku !== "string" ||
    typeof customer_no !== "string" ||
    !order_id.trim() ||
    !sku.trim() ||
    !customer_no.trim()
  ) {
    return res.status(400).json({
      success: false,
      message: "Data transaksi belum lengkap"
    });
  }

  const cleanOrderId = order_id.trim();
  const cleanSku = sku.trim();
  const cleanCustomerNo = customer_no.trim();
  const cleanPaymentMethod = typeof payment_method === "string" ? payment_method.trim().toLowerCase() : "";
  const allowedPaymentMethodIds = new Set(["qris","other_qris","gopay","shopeepay","bca_va","bni_va","bri_va","permata_va","cimb_va","danamon_va","bsi_va","echannel","indomaret","alfamart"]);
  if (!allowedPaymentMethodIds.has(cleanPaymentMethod)) {
    return res.status(400).json({ success: false, message: "Pilih metode pembayaran yang tersedia" });
  }

  // Core API tidak memakai Snap Merchant Preferences. Ketersediaan aktual
  // diverifikasi oleh endpoint /v2/charge; Midtrans akan menolak channel yang
  // belum diaktifkan pada akun merchant.

  if (
    cleanOrderId.length > 50 ||
    !/^[A-Za-z0-9._~-]+$/.test(cleanOrderId) ||
    cleanSku.length > 200 ||
    cleanCustomerNo.length > 200
  ) {
    return res.status(400).json({
      success: false,
      message: "Data transaksi tidak valid"
    });
  }

  let parsedSupabaseUrl;

  try {
    parsedSupabaseUrl = new URL(SUPABASE_URL);
    if (
      !["https:", "http:"].includes(parsedSupabaseUrl.protocol) ||
      !parsedSupabaseUrl.hostname
    ) {
      throw new Error("URL tidak valid");
    }
  } catch {
    return res.status(500).json({
      success: false,
      message: "Konfigurasi URL Supabase tidak valid"
    });
  }

  const supabaseUrl = parsedSupabaseUrl.toString().replace(/\/+$/, "");

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  const headers = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json"
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  let lockClaimed = false;
  let midtransRequestStarted = false;

  async function releaseLock() {
    const releaseController = new AbortController();
    const releaseTimer = setTimeout(
      () => releaseController.abort(),
      10000
    );

    try {
      const response = await fetch(
        `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(cleanOrderId)}&payment_creation_status=eq.creating&payment_status=eq.pending`,
        {
          method: "PATCH",
          headers: {
            ...headers,
            Prefer: "return=representation"
          },
          body: JSON.stringify({
            payment_creation_status: "idle",
            payment_lock_at: null
          }),
          signal: releaseController.signal
        }
      );

      if (!response.ok) {
        throw new Error("Gagal melepaskan pengunci pembayaran");
      }

      const rows = await readJsonLimited(
        response,
        "Respons pelepasan pengunci Supabase"
      );

      if (!Array.isArray(rows) || rows.length !== 1) {
        throw new Error("Pengunci pembayaran gagal diverifikasi");
      }

      lockClaimed = false;
    } finally {
      clearTimeout(releaseTimer);
    }
  }

  // Retry penyimpanan URL checkout maksimal 3 kali.
  // Setelah setiap PATCH, baca ulang Supabase untuk memastikan apakah update
  // berhasil walaupun respons PATCH hilang atau terputus.
  async function saveCheckoutUrl(paymentRecord) {
    const serializedPayment = JSON.stringify(paymentRecord);
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const updateResponse = await fetch(
          `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(cleanOrderId)}&payment_creation_status=eq.creating&payment_status=eq.pending`,
          {
            method: "PATCH",
            headers: {
              ...headers,
              Prefer: "return=representation"
            },
            body: JSON.stringify({
              payment_creation_status: "created",
              payment_url: serializedPayment
            }),
            signal: controller.signal
          }
        );

        if (updateResponse.ok) {
          const updatedRows = await readJsonLimited(
            updateResponse,
            "Respons penyimpanan pesanan Supabase"
          );

          if (Array.isArray(updatedRows) && updatedRows.length === 1) {
            return true;
          }
        } else {
          const errorText = await updateResponse.text().catch(() => "");
          console.error("PAYMENT_STATUS_SAVE_ATTEMPT_FAILED:", {
            orderId: cleanOrderId,
            attempt,
            httpStatus: updateResponse.status,
            error: errorText.slice(0, 500)
          });
        }
      } catch (saveError) {
        console.error("PAYMENT_STATUS_SAVE_ATTEMPT_ERROR:", {
          orderId: cleanOrderId,
          attempt,
          message: saveError.message
        });
      }

      try {
        const verifyResponse = await fetch(
          `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(cleanOrderId)}&select=payment_creation_status,payment_status,payment_url&limit=1`,
          {
            method: "GET",
            headers,
            signal: controller.signal
          }
        );

        if (verifyResponse.ok) {
          const rows = await readJsonLimited(
            verifyResponse,
            "Verifikasi checkout Supabase"
          );
          const current = rows?.[0];

          if (
            current?.payment_creation_status === "created" &&
            current?.payment_status === "pending" &&
            current?.payment_url === serializedPayment
          ) {
            return true;
          }

          // Status telah berubah oleh proses lain: jangan menimpa.
          if (
            current &&
            (
              current.payment_creation_status !== "creating" ||
              current.payment_status !== "pending"
            )
          ) {
            return false;
          }
        }
      } catch (verifyError) {
        console.error("PAYMENT_STATUS_VERIFY_ERROR:", {
          orderId: cleanOrderId,
          attempt,
          message: verifyError.message
        });
      }
    }

    return false;
  }

  try {
    // VERIFIKASI LOGIN OPSIONAL
    let user = null;

    const authorization = req.headers.authorization;

    if (authorization) {
      if (
        typeof authorization !== "string" ||
        !authorization.startsWith("Bearer ")
      ) {
        return res.status(401).json({
          success: false,
          message: "Format token login tidak valid"
        });
      }

      const loginToken = authorization.slice(7).trim();

      if (!loginToken) {
        return res.status(401).json({
          success: false,
          message: "Token login kosong"
        });
      }

      const authResponse = await fetch(
        `${supabaseUrl}/auth/v1/user`,
        {
          method: "GET",
          headers: {
            apikey: SUPABASE_SECRET_KEY,
            Authorization: `Bearer ${loginToken}`
          },
          signal: controller.signal
        }
      );

      if (!authResponse.ok) {
        return res.status(401).json({
          success: false,
          message: "Token login tidak valid"
        });
      }

      user = await readJsonLimited(
        authResponse,
        "Respons autentikasi Supabase"
      );

      if (typeof user?.id !== "string" || !user.id.trim()) {
        return res.status(401).json({
          success: false,
          message: "Identitas pengguna tidak valid"
        });
      }
    }

    // TOKEN WAJIB UNTUK PEMBELI TAMU
    if (!user) {
      if (
        typeof guest_access_token !== "string" ||
        guest_access_token.length < 20 ||
        guest_access_token.length > 200
      ) {
        return res.status(401).json({
          success: false,
          message: "Token akses pesanan tamu tidak valid"
        });
      }
    }

    // AMBIL PESANAN MILIK PEMBELI
    const params = new URLSearchParams({
      select:
        "order_id,user_id,guest_access_token_hash,sku,customer_no,product_name,modal,selling_price,price_type,flash_sale_id,promo_price,payment_status,payment_creation_status,payment_url",
      order_id: `eq.${cleanOrderId}`,
      limit: "1"
    });

    if (user) {
      params.set("user_id", `eq.${user.id}`);
    } else {
      params.set("user_id", "is.null");
    }

    const orderResponse = await fetch(
      `${supabaseUrl}/rest/v1/orders?${params}`,
      {
        method: "GET",
        headers,
        signal: controller.signal
      }
    );

    if (!orderResponse.ok) {
      throw new Error("Gagal mengambil data pesanan");
    }

    const orders = await readJsonLimited(
      orderResponse,
      "Respons pesanan Supabase"
    );
    const order = orders[0];

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Pesanan tidak ditemukan"
      });
    }

    if (
      (user && order.user_id !== user.id) ||
      (!user && order.user_id !== null)
    ) {
      return res.status(404).json({
        success: false,
        message: "Pesanan tidak ditemukan"
      });
    }

    // VERIFIKASI SHA-256 TOKEN TAMU
    if (!user) {
      const storedHash = order.guest_access_token_hash;

      const suppliedHash = crypto
        .createHash("sha256")
        .update(guest_access_token, "utf8")
        .digest("hex");

      if (
        typeof storedHash !== "string" ||
        !/^[a-f0-9]{64}$/i.test(storedHash) ||
        !safeEqual(suppliedHash, storedHash.toLowerCase())
      ) {
        return res.status(404).json({
          success: false,
          message: "Pesanan tidak ditemukan"
        });
      }
    }

    // VALIDASI DATA PESANAN
    if (
      order.sku !== cleanSku ||
      order.customer_no !== cleanCustomerNo
    ) {
      return res.status(400).json({
        success: false,
        message: "Data pesanan tidak cocok"
      });
    }

    if (order.payment_status !== "pending") {
      return res.status(409).json({
        success: false,
        message: "Pesanan bukan berstatus pending"
      });
    }

    // Pembayaran Core API yang sudah dibuat dipakai kembali, tidak membuat charge ganda.
    if (order.payment_creation_status === "created") {
      let savedPayment;
      try { savedPayment = JSON.parse(order.payment_url || "{}"); } catch { savedPayment = null; }
      if (!savedPayment || savedPayment.core_api !== true || !savedPayment.transaction_id) {
        return res.status(409).json({success:false,uncertain:true,message:"Transaksi pembayaran sudah tercatat tetapi detail Core API tidak dapat dibaca. Hubungi admin; jangan membuat pesanan baru.",order_id:cleanOrderId});
      }
      return res.status(200).json({success:true,reused:true,mode,message:"Instruksi pembayaran yang sudah dibuat digunakan kembali",order_id:cleanOrderId,payment:savedPayment});
    }

    // Jangan reset status creating otomatis. Request sebelumnya mungkin sudah
    // diterima Midtrans walaupun respons atau penyimpanan internal gagal.
    if (order.payment_creation_status === "creating") {
      return res.status(409).json({
        success: false,
        uncertain: true,
        message:
          "Pembuatan pembayaran sebelumnya belum dapat dipastikan. Jangan membuat tagihan baru; pesanan perlu direkonsiliasi.",
        order_id: cleanOrderId
      });
    }

    if (order.payment_creation_status !== "idle") {
      return res.status(409).json({
        success: false,
        message: "Status penguncian pembayaran tidak dikenal"
      });
    }

    const amount = Number(order.selling_price);
    const modal = Number(order.modal);

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Nominal pembayaran tidak valid"
      });
    }

    if (!Number.isSafeInteger(modal) || modal <= 0) {
      return res.status(400).json({
        success: false,
        message: "Modal pesanan tidak valid"
      });
    }

    const isFlashSaleOrder = order.price_type === "flash_sale";
    const expectedSellingPrice = isFlashSaleOrder
      ? Number(order.promo_price)
      : Math.round(modal * 1.13);

    if (
      !Number.isSafeInteger(expectedSellingPrice) ||
      expectedSellingPrice <= 0 ||
      (isFlashSaleOrder && (!order.flash_sale_id || expectedSellingPrice < modal)) ||
      (!isFlashSaleOrder && order.price_type !== "regular" && order.price_type !== null) ||
      amount !== expectedSellingPrice
    ) {
      console.error("PAYMENT_ORDER_PRICE_MISMATCH:", {
        orderId: cleanOrderId,
        modal,
        storedAmount: amount,
        expectedAmount: expectedSellingPrice
      });

      return res.status(409).json({
        success: false,
        message: "Nominal pesanan tidak sesuai dengan harga yang tersimpan. Pesanan perlu diperiksa.",
        order_id: cleanOrderId
      });
    }

    // KUNCI ATOMIK SUPABASE
    const lockResponse = await fetch(
      `${supabaseUrl}/rest/v1/rpc/claim_order_payment_lock`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          p_order_id: cleanOrderId
        }),
        signal: controller.signal
      }
    );

    if (!lockResponse.ok) {
      console.error(
        "PAYMENT_LOCK_ERROR:",
        await lockResponse.text()
      );

      throw new Error("Gagal mengunci pesanan di Supabase");
    }

    const lockResult = await readJsonLimited(
      lockResponse,
      "Respons penguncian Supabase"
    );

    if (lockResult !== true) {
      return res.status(409).json({
        success: false,
        message:
          "Pesanan sedang diproses atau sudah memiliki permintaan pembayaran.",
        order_id: cleanOrderId
      });
    }

    lockClaimed = true;

    // CEK SALDO DIGIFLAZZ SEBELUM MEMBUAT PEMBAYARAN
    let deposit;

    try {
      deposit = await checkDigiflazzDeposit();
    } catch (balanceError) {
      console.error(
        "DIGIFLAZZ_BALANCE_CHECK_ERROR:",
        balanceError.message
      );

      await releaseLock();

      return res.status(503).json({
        success: false,
        message:
          "Saldo Digiflazz gagal diperiksa. Pembayaran belum dibuat. Silakan coba kembali.",
        order_id: cleanOrderId
      });
    }

    // SALDO HARUS MENCUKUPI MODAL PESANAN
    if (deposit < modal) {
      await releaseLock();

      return res.status(409).json({
        success: false,
        message:
          "Saldo Digiflazz tidak mencukupi untuk memproses pesanan ini. Silakan coba kembali nanti.",
        order_id: cleanOrderId
      });
    }

    // MIDTRANS CORE API — SNAP DIHAPUS SEPENUHNYA.
    const apiBase = mode === "production"
      ? "https://api.midtrans.com"
      : "https://api.sandbox.midtrans.com";
    const auth = Buffer.from(`${serverKey}:`).toString("base64");
    const chargeBody = {
      transaction_details: { order_id: order.order_id, gross_amount: amount },
      item_details: [{ id: cleanSku, price: amount, quantity: 1, name: String(order.product_name || cleanSku).slice(0, 50) }]
    };
    let expectedPaymentType = cleanPaymentMethod;
    if (cleanPaymentMethod === "qris" || cleanPaymentMethod === "other_qris") {
      chargeBody.payment_type = "qris";
      chargeBody.qris = { acquirer: cleanPaymentMethod === "other_qris" ? "airpay_shopee" : "gopay" };
      expectedPaymentType = "qris";
    } else if (cleanPaymentMethod === "gopay") {
      chargeBody.payment_type = "gopay";
      chargeBody.gopay = {};
    } else if (cleanPaymentMethod === "shopeepay") {
      chargeBody.payment_type = "shopeepay";
      chargeBody.shopeepay = { callback_url: `${process.env.APP_URL || "https://toko-cv2.vercel.app"}/?payment_return=1&order_id=${encodeURIComponent(cleanOrderId)}` };
    } else if (["bca_va","bni_va","bri_va","permata_va","cimb_va","danamon_va","bsi_va"].includes(cleanPaymentMethod)) {
      const bank = cleanPaymentMethod.replace("_va", "");
      chargeBody.payment_type = "bank_transfer";
      chargeBody.bank_transfer = { bank };
      expectedPaymentType = "bank_transfer";
    } else if (cleanPaymentMethod === "echannel") {
      chargeBody.payment_type = "echannel";
      chargeBody.echannel = { bill_info1: "TOKOCV2", bill_info2: cleanOrderId.slice(0, 20) };
    } else if (cleanPaymentMethod === "indomaret" || cleanPaymentMethod === "alfamart") {
      chargeBody.payment_type = "cstore";
      chargeBody.cstore = { store: cleanPaymentMethod, message: "TOKOCV2" };
      expectedPaymentType = "cstore";
    } else {
      await releaseLock();
      return res.status(400).json({success:false,message:"Metode pembayaran belum didukung oleh integrasi Core API TOKOCV2."});
    }

    midtransRequestStarted = true;
    const chargeResponse = await fetch(`${apiBase}/v2/charge`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(chargeBody),
      signal: controller.signal
    });
    const charge = await readJsonLimited(chargeResponse, "Respons Core API Midtrans");
    if (!chargeResponse.ok || String(charge?.status_code || "") !== "201" || charge?.order_id !== cleanOrderId || !charge?.transaction_id) {
      console.error("MIDTRANS_CORE_CHARGE_ERROR:", {httpStatus:chargeResponse.status,response:charge});
      if (chargeResponse.status >= 500 || chargeResponse.status === 408) {
        return res.status(502).json({success:false,uncertain:true,message:"Midtrans belum memberikan kepastian hasil pembuatan pembayaran. Jangan membuat tagihan baru; hubungi admin untuk rekonsiliasi.",order_id:cleanOrderId});
      }
      await releaseLock();
      return res.status(400).json({success:false,message:charge?.status_message || charge?.message || "Midtrans menolak metode pembayaran. Pastikan metode tersebut aktif pada akun Core API."});
    }

    const actions = Array.isArray(charge.actions) ? charge.actions : [];
    const actionUrl = (name) => actions.find(a => a?.name === name && typeof a.url === "string")?.url || "";
    const payment = {
      core_api: true, transaction_id: charge.transaction_id, order_id: cleanOrderId,
      payment_type: charge.payment_type || expectedPaymentType,
      transaction_status: charge.transaction_status || "pending",
      gross_amount: charge.gross_amount || String(amount),
      expiry_time: charge.expiry_time || null,
      qr_url: actionUrl("generate-qr-code-v2") || actionUrl("generate-qr-code") || "",
      deeplink_url: actionUrl("deeplink-redirect") || actionUrl("mobile_web_checkout_url") || "",
      redirect_url: actionUrl("deeplink-redirect") || actionUrl("mobile_web_checkout_url") || "",
      va_numbers: Array.isArray(charge.va_numbers) ? charge.va_numbers : [],
      permata_va_number: charge.permata_va_number || "",
      bill_key: charge.bill_key || "", biller_code: charge.biller_code || "",
      payment_code: charge.payment_code || "", store: charge.store || "",
      payment_method: cleanPaymentMethod, status_message: charge.status_message || "Menunggu pembayaran"
    };
    const serialized = JSON.stringify(payment);
    const checkoutSaved = await saveCheckoutUrl(payment);
    if (!checkoutSaved) {
      console.error("CORE_PAYMENT_SAVE_UNVERIFIED:", cleanOrderId);
      return res.status(502).json({success:false,uncertain:true,message:"Transaksi mungkin sudah dibuat Midtrans, tetapi instruksi pembayaran belum tersimpan. Jangan membuat tagihan baru; hubungi admin.",order_id:cleanOrderId});
    }
    lockClaimed = false;
    return res.status(200).json({success:true,mode,message:"Instruksi pembayaran Core API berhasil dibuat",order_id:cleanOrderId,payment});

  } catch (error) {
    console.error("CREATE_PAYMENT_ERROR:", error.message);

    if (
      error.name === "AbortError" ||
      error.name === "TimeoutError"
    ) {
      return res.status(504).json({
        success: false,
        uncertain: midtransRequestStarted,
        message: midtransRequestStarted
          ? "Respons Midtrans timeout. Jangan membuat tagihan baru sebelum status diperiksa."
          : "Permintaan timeout sebelum hasil pembayaran dapat dipastikan.",
        order_id: cleanOrderId
      });
    }

    return res.status(500).json({
      success: false,
      uncertain: lockClaimed,
      message: lockClaimed
        ? "Proses pembayaran belum dapat dipastikan. Pengunci dipertahankan untuk mencegah tagihan ganda."
        : "Terjadi kesalahan saat membuat pembayaran",
      order_id: cleanOrderId
    });
  } finally {
    clearTimeout(timer);
  }
}

