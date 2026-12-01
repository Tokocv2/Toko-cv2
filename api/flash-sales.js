module.exports = async function (req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (req.method !== "GET") return res.status(405).json({ success: false, message: "Method not allowed" });
  const url = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = String(process.env.SUPABASE_SECRET_KEY || "").trim();
  if (!url || !key) return res.status(503).json({ success: false, message: "Konfigurasi belum tersedia" });
  try {
    const now = new Date().toISOString();
    const q = new URLSearchParams({ select: "sku,product_name,promo_price,starts_at,ends_at,quota,sold_count", is_active: "eq.true", starts_at: `lte.${now}`, ends_at: `gt.${now}`, order: "ends_at.asc", limit: "100" });
    const r = await fetch(`${url}/rest/v1/flash_sales?${q}`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000), cache: "no-store" });
    if (!r.ok) return res.status(503).json({ success: false, message: "Flash Sale sementara tidak tersedia" });
    const rows = await r.json();
    return res.status(200).json({ success: true, flash_sales: Array.isArray(rows) ? rows.filter(x => Number(x.quota) > Number(x.sold_count)) : [] });
  } catch (e) {
    console.error("FLASH_SALES_PUBLIC_ERROR", e.message);
    return res.status(503).json({ success: false, message: "Flash Sale sementara tidak tersedia" });
  }
};
