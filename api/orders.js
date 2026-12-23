import crypto from "node:crypto";

export default async function handler(req, res) {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").trim();
  const supabaseKey = String(process.env.SUPABASE_SECRET_KEY || "").trim();
  const midtransMode = String(process.env.MIDTRANS_MODE || "sandbox").trim().toLowerCase();

  if (!["sandbox", "production"].includes(midtransMode)) {
    return res.status(500).json({
      success: false,
      message: "Konfigurasi mode pembayaran tidak valid"
    });
  }

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({
      success: false,
      message: "Konfigurasi Supabase belum lengkap"
    });
  }

  let parsedSupabaseUrl;

  try {
    parsedSupabaseUrl = new URL(supabaseUrl);
    if (
      !["https:", "http:"].includes(parsedSupabaseUrl.protocol) ||
      !parsedSupabaseUrl.hostname ||
      parsedSupabaseUrl.username ||
      parsedSupabaseUrl.password ||
      (midtransMode === "production" && parsedSupabaseUrl.protocol !== "https:")
    ) {
      throw new Error("URL tidak valid");
    }
  } catch {
    return res.status(500).json({
      success: false,
      message: "Konfigurasi URL Supabase tidak valid"
    });
  }

  const baseUrl = parsedSupabaseUrl.toString().replace(/\/+$/, "");

  const supabaseHeaders = {
    apikey: supabaseKey,
    Authorization: `Bearer ${supabaseKey}`,
    "Content-Type": "application/json"
  };

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

  // DIAGNOSTIK KONEKSI SUPABASE
  if (req.method === "GET") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(
        `${baseUrl}/rest/v1/orders?select=order_id&limit=0`,
        {
          method: "GET",
          headers: supabaseHeaders,
          signal: controller.signal,
          cache: "no-store"
        }
      );

      if (!response.ok) {
        console.error(
          "ORDERS_HEALTH_ERROR:",
          response.status,
          await response.text()
        );

        return res.status(503).json({
          success: false,
          message: "Koneksi Supabase belum berhasil"
        });
      }

      return res.status(200).json({
        success: true,
        message: "Koneksi TOKOCV2 ke Supabase berhasil"
      });
    } catch (error) {
      console.error("ORDERS_HEALTH_ERROR:", error.message);

      return res.status(500).json({
        success: false,
        message: "Koneksi Supabase gagal"
      });
    } finally {
      clearTimeout(timer);
    }
  }

  // HANYA POST UNTUK MEMBUAT PESANAN
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");

    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let quotaReservation = null;
  let orderInsertStarted = false;

  try {
    if (
      !req.body ||
      typeof req.body !== "object" ||
      Array.isArray(req.body)
    ) {
      return res.status(400).json({
        success: false,
        message: "Format data pesanan tidak valid"
      });
    }

    // LOGIN OPSIONAL
    let user = null;

    const authHeader = req.headers.authorization;

    if (authHeader) {
      if (
        typeof authHeader !== "string" ||
        !authHeader.startsWith("Bearer ")
      ) {
        return res.status(401).json({
          success: false,
          message: "Format token login tidak valid"
        });
      }

      const accessToken = authHeader.slice(7).trim();

      if (!accessToken) {
        return res.status(401).json({
          success: false,
          message: "Token login kosong"
        });
      }

      const userResponse = await fetch(
        `${baseUrl}/auth/v1/user`,
        {
          method: "GET",
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${accessToken}`
          },
          signal: controller.signal
        }
      );

      if (!userResponse.ok) {
        return res.status(401).json({
          success: false,
          message: "Sesi login tidak valid"
        });
      }

      user = await userResponse.json();

      if (!user || typeof user.id !== "string" || !user.id) {
        return res.status(401).json({
          success: false,
          message: "Identitas pengguna tidak valid"
        });
      }
    }

    // VALIDASI DATA PESANAN
    const {
      sku,
      player_id,
      player_server,
      game
    } = req.body || {};

    if (
      typeof sku !== "string" ||
      !sku.trim() ||
      sku.trim().length > 200
    ) {
      return res.status(400).json({
        success: false,
        message: "SKU produk tidak valid"
      });
    }

    if (
      typeof player_id !== "string" ||
      !player_id.trim() ||
      player_id.trim().length > 100 ||
      /[\u0000-\u001F\u007F|]/.test(player_id)
    ) {
      return res.status(400).json({
        success: false,
        message: "ID atau nomor tujuan wajib diisi dengan benar"
      });
    }

    if (
      player_server !== undefined &&
      player_server !== null &&
      (
        typeof player_server !== "string" ||
        player_server.trim().length > 50 ||
        /[\u0000-\u001F\u007F|]/.test(player_server)
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Server atau Zone ID tidak valid"
      });
    }

    if (
      game !== undefined &&
      game !== null &&
      (
        typeof game !== "string" ||
        game.trim().length > 100 ||
        /[\u0000-\u001F\u007F]/.test(game)
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Data game tidak valid"
      });
    }

    const cleanSku = sku.trim();
    const playerId = player_id.trim();
    const playerServer = (player_server || "").trim();

    const customerNo = playerServer
      ? `${playerId}|${playerServer}`
      : playerId;

    if (customerNo.length > 200) {
      return res.status(400).json({
        success: false,
        message: "Nomor tujuan terlalu panjang"
      });
    }

    // AMBIL DAFTAR PRODUK
    const productsResponse = await fetch(
      "https://toko-cv2.vercel.app/api/products",
      {
        method: "GET",
        cache: "no-store",
        signal: controller.signal
      }
    );

    if (!productsResponse.ok) {
      const detail = await productsResponse.text();

      console.error("ORDERS_PRODUCTS_ERROR:", {
        status: productsResponse.status,
        detail: detail.slice(0, 1000)
      });

      return res.status(503).json({
        success: false,
        message: "Daftar produk belum tersedia"
      });
    }

    let productsResult;

    try {
      productsResult = await productsResponse.json();
    } catch {
      return res.status(503).json({
        success: false,
        message: "Respons daftar produk tidak valid"
      });
    }

    if (!Array.isArray(productsResult?.data)) {
      console.error("ORDERS_PRODUCTS_INVALID_DATA");

      return res.status(503).json({
        success: false,
        message: "Data produk tidak valid"
      });
    }

    const product = productsResult.data.find(
      item => item && item.buyer_sku_code === cleanSku
    );

    if (!product) {
      return res.status(400).json({
        success: false,
        message: "Produk tidak ditemukan"
      });
    }

    // VALIDASI HARGA MODAL
    const modal = Number(product.price);

    if (
      !Number.isSafeInteger(modal) ||
      modal <= 0
    ) {
      console.error("ORDERS_INVALID_PRODUCT_PRICE:", cleanSku);

      return res.status(400).json({
        success: false,
        message: "Harga modal produk tidak valid"
      });
    }

    // FLASH SALE: harga promo hanya berlaku selama jadwal aktif dan kuota tersedia.
    // Harga modal selalu berasal dari pricelist Digiflazz; promo tidak boleh di bawah modal.
    let flashSale = null;
    let quotaReserved = false;
    const nowIso = new Date().toISOString();
    const saleQuery = new URLSearchParams({
      select: "id,sku,product_name,promo_price,starts_at,ends_at,quota,sold_count",
      sku: `eq.${cleanSku}`,
      is_active: "eq.true",
      starts_at: `lte.${nowIso}`,
      ends_at: `gt.${nowIso}`,
      order: "created_at.desc",
      limit: "1"
    });
    const saleResponse = await fetch(`${baseUrl}/rest/v1/flash_sales?${saleQuery}`, {
      headers: supabaseHeaders,
      signal: controller.signal,
      cache: "no-store"
    });
    if (!saleResponse.ok) {
      console.error("FLASH_SALE_LOOKUP_ERROR", saleResponse.status, (await saleResponse.text()).slice(0, 500));
      return res.status(503).json({ success: false, message: "Sistem promo belum siap. Silakan coba kembali." });
    }
    const saleRows = await saleResponse.json();
    if (Array.isArray(saleRows) && saleRows.length) flashSale = saleRows[0];

    let hargaJual = Math.round(modal * 1.13);
    let untung = hargaJual - modal;
    if (flashSale) {
      const promoPrice = Number(flashSale.promo_price);
      if (!Number.isSafeInteger(promoPrice) || promoPrice < modal) {
        console.error("FLASH_SALE_PRICE_FLOOR_REJECTED", { sku: cleanSku, modal, promoPrice });
        return res.status(409).json({ success: false, message: "Harga Flash Sale tidak memenuhi batas aman modal." });
      }
      const claimResponse = await fetch(`${baseUrl}/rest/v1/rpc/claim_flash_sale_quota`, {
        method: "POST",
        headers: supabaseHeaders,
        body: JSON.stringify({ p_flash_sale_id: flashSale.id }),
        signal: controller.signal
      });
      if (!claimResponse.ok) {
        console.error("FLASH_SALE_QUOTA_CLAIM_ERROR", claimResponse.status, (await claimResponse.text()).slice(0, 500));
        return res.status(503).json({ success: false, message: "Kuota promo belum dapat diverifikasi. Silakan coba kembali." });
      }
      const claimed = await claimResponse.json();
      if (claimed !== true) {
        return res.status(409).json({ success: false, message: "Maaf, kuota Flash Sale sudah habis atau promonya berakhir." });
      }
      quotaReserved = true;
      quotaReservation = { baseUrl, flashSaleId: flashSale.id };
      hargaJual = promoPrice;
      untung = hargaJual - modal;
    }

    if (
      !Number.isSafeInteger(hargaJual) ||
      hargaJual <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Harga jual tidak valid"
      });
    }

    // ID PESANAN UNIK
    const orderId = `TCV2-${crypto.randomUUID()}`;

    const productName =
      typeof product.product_name === "string" &&
      product.product_name.trim()
        ? product.product_name.trim()
        : cleanSku;

    // TOKEN KHUSUS PEMBELI TAMU
    const guestAccessToken = user
      ? null
      : crypto.randomBytes(32).toString("base64url");

    const guestAccessTokenHash = guestAccessToken
      ? crypto
          .createHash("sha256")
          .update(guestAccessToken, "utf8")
          .digest("hex")
      : null;

    // SIMPAN PESANAN KE SUPABASE. Jika koneksi putus setelah request dikirim,
    // hasil insert dianggap tidak pasti; kuota tidak dilepas agar tidak oversell.
    orderInsertStarted = true;
    const saveResponse = await fetch(
      `${baseUrl}/rest/v1/orders`,
      {
        method: "POST",
        headers: {
          ...supabaseHeaders,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          user_id: user ? user.id : null,
          order_id: orderId,
          customer_no: customerNo,
          player_id: playerId,
          player_server: playerServer || null,
          sku: cleanSku,
          product_name: productName,
          modal: modal,
          selling_price: hargaJual,
          profit: untung,
          price_type: flashSale ? "flash_sale" : "regular",
          flash_sale_id: flashSale ? flashSale.id : null,
          promo_price: flashSale ? hargaJual : null,

          // SIMPAN HASH TOKEN SAJA
          guest_access_token_hash: guestAccessTokenHash,

          payment_status: "pending",
          payment_creation_status: "idle",
          topup_status: "pending"
        }),
        signal: controller.signal
      }
    );

    const saveText = await saveResponse.text();

    if (!saveResponse.ok) {
      if (quotaReserved) {
        await fetch(`${baseUrl}/rest/v1/rpc/release_flash_sale_quota`, {
          method: "POST", headers: supabaseHeaders,
          body: JSON.stringify({ p_flash_sale_id: flashSale.id }),
          signal: controller.signal
        }).catch(() => {});
      }
      console.error("SUPABASE_SAVE_ORDER_ERROR:", {
        status: saveResponse.status,
        detail: saveText.slice(0, 1500)
      });

      return res.status(500).json({
        success: false,
        message: "Gagal menyimpan pesanan"
      });
    }

    let savedOrders;

    try {
      savedOrders = JSON.parse(saveText);
    } catch {
      console.error("SUPABASE_SAVE_ORDER_INVALID_RESPONSE; quota retained for reconciliation");
      return res.status(500).json({
        success: false,
        message: "Respons penyimpanan pesanan tidak valid"
      });
    }

    const savedOrder = Array.isArray(savedOrders) && savedOrders.length === 1
      ? savedOrders[0]
      : null;

    if (
      !savedOrder ||
      savedOrder.order_id !== orderId ||
      savedOrder.sku !== cleanSku ||
      savedOrder.customer_no !== customerNo ||
      Number(savedOrder.modal) !== modal ||
      Number(savedOrder.selling_price) !== hargaJual ||
      savedOrder.price_type !== (flashSale ? "flash_sale" : "regular") ||
      (flashSale && savedOrder.flash_sale_id !== flashSale.id) ||
      savedOrder.payment_status !== "pending" ||
      savedOrder.payment_creation_status !== "idle" ||
      savedOrder.topup_status !== "pending"
    ) {
      console.error("SUPABASE_SAVE_ORDER_UNVERIFIED; quota retained for reconciliation:", orderId);
      return res.status(500).json({
        success: false,
        message: "Penyimpanan pesanan belum berhasil diverifikasi"
      });
    }

    // Kuota sudah terpakai oleh pesanan yang berhasil dibuat; jangan dilepas.
    quotaReservation = null;

    // PESANAN BERHASIL DIBUAT
    return res.status(201).json({
      success: true,
      message: "Pesanan berhasil dibuat",
      order_id: orderId,
      product_name: productName,
      sku: cleanSku,
      customer_no: customerNo,
      selling_price: hargaJual,
      price_type: flashSale ? "flash_sale" : "regular",
      flash_sale: flashSale ? { product_name: flashSale.product_name, promo_price: hargaJual, ends_at: flashSale.ends_at } : null,
      payment_status: "pending",
      payment_creation_status: "idle",
      topup_status: "pending",
      customer_type: user ? "registered" : "guest",

      // TOKEN ASLI HANYA DIKIRIM KE PEMBELI TAMU
      guest_access_token: guestAccessToken
    });

  } catch (error) {
    if (quotaReservation && !orderInsertStarted) {
      await fetch(`${quotaReservation.baseUrl}/rest/v1/rpc/release_flash_sale_quota`, {
        method: "POST",
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ p_flash_sale_id: quotaReservation.flashSaleId }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {});
      quotaReservation = null;
    }
    console.error("ORDERS_ERROR:", {
      message: error.message,
      name: error.name
    });

    if (
      error.name === "AbortError" ||
      error.name === "TimeoutError"
    ) {
      return res.status(504).json({
        success: false,
        message: "Permintaan pembuatan pesanan timeout"
      });
    }

    return res.status(500).json({
      success: false,
      message: "Terjadi kesalahan saat membuat pesanan"
    });

  } finally {
    clearTimeout(timer);
  }
}
