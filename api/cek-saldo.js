import crypto from "node:crypto";
import https from "node:https";

const DIGIFLAZZ_URL = "https://api.digiflazz.com/v1/cek-saldo";
const MAX_RESPONSE_SIZE = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30000;
const MIN_PROXY_NODE_VERSION = { major: 24, minor: 5 };

function isSupportedNodeForProxy() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > MIN_PROXY_NODE_VERSION.major ||
    (major === MIN_PROXY_NODE_VERSION.major && minor >= MIN_PROXY_NODE_VERSION.minor);
}

function validateProxyUrl(value) {
  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error("DIGIFLAZZ_PROXY_URL tidak valid");
  }

  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Format DIGIFLAZZ_PROXY_URL tidak didukung");
  }

  return parsed.toString();
}

function validateBalanceResponse(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Struktur respons Digiflazz tidak valid");
  }

  const rawBalance = payload.data?.deposit;
  const balance = typeof rawBalance === "number"
    ? rawBalance
    : typeof rawBalance === "string" && rawBalance.trim() !== ""
      ? Number(rawBalance)
      : NaN;

  if (!Number.isFinite(balance) || balance < 0) {
    throw new Error("Saldo tidak ditemukan atau format saldo Digiflazz tidak valid");
  }

  return balance;
}

function requestDigiflazz(agent, body) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = https.request(
      DIGIFLAZZ_URL,
      {
        method: "POST",
        agent,
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body)
        }
      },
      (response) => {
        const chunks = [];
        let totalBytes = 0;

        response.on("data", (chunk) => {
          if (settled) return;

          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buffer.byteLength;

          if (totalBytes > MAX_RESPONSE_SIZE) {
            response.destroy();
            fail(new Error("Respons Digiflazz melebihi batas ukuran"));
            return;
          }

          chunks.push(buffer);
        });

        response.on("aborted", () => {
          fail(new Error("Respons Digiflazz terputus sebelum selesai"));
        });

        response.on("error", fail);

        response.on("end", () => {
          if (settled) return;

          const statusCode = Number(response.statusCode || 0);
          if (statusCode < 200 || statusCode >= 300) {
            fail(new Error(`Digiflazz mengembalikan HTTP ${statusCode || "tidak diketahui"}`));
            return;
          }

          try {
            const responseText = Buffer.concat(chunks, totalBytes).toString("utf8");
            if (!responseText) throw new Error("Respons Digiflazz kosong");

            const payload = JSON.parse(responseText);
            const balance = validateBalanceResponse(payload);

            settled = true;
            resolve({ balance });
          } catch (error) {
            fail(error);
          }
        });
      }
    );

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error("Koneksi Digiflazz timeout"));
    });

    request.on("error", fail);
    request.end(body);
  });
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader?.("Allow", "GET");
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  res.setHeader?.("Cache-Control", "no-store, max-age=0");
  res.setHeader?.("Pragma", "no-cache");

  const username = String(process.env.DIGIFLAZZ_USERNAME || "").trim();
  // Sengaja tetap menggunakan Production key sesuai konfigurasi endpoint sebelumnya.
  const apiKey = String(process.env.DIGIFLAZZ_PROD_KEY || "").trim();
  const proxyValue = String(process.env.DIGIFLAZZ_PROXY_URL || "").trim();
  const adminSecret = String(process.env.CEK_SALDO_SECRET || "");

  if (!username || !apiKey || !proxyValue || !adminSecret) {
    return res.status(500).json({
      success: false,
      message: "Konfigurasi server belum lengkap"
    });
  }

  const authHeader = String(req.headers?.authorization || "");
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const suppliedSecret = match ? match[1].trim() : "";
  const expected = Buffer.from(adminSecret, "utf8");
  const supplied = Buffer.from(suppliedSecret, "utf8");

  if (
    !suppliedSecret ||
    supplied.length !== expected.length ||
    !crypto.timingSafeEqual(supplied, expected)
  ) {
    return res.status(401).json({
      success: false,
      message: "Akses ditolak"
    });
  }

  let agent;

  try {
    if (!isSupportedNodeForProxy()) {
      throw new Error("Proxy bawaan memerlukan Node.js 24.5.0 atau lebih baru");
    }

    const proxyUrl = validateProxyUrl(proxyValue);
    agent = new https.Agent({
      proxyEnv: { HTTPS_PROXY: proxyUrl },
      maxSockets: 1
    });

    const sign = crypto
      .createHash("md5")
      .update(username + apiKey + "depo", "utf8")
      .digest("hex");

    const body = JSON.stringify({
      cmd: "deposit",
      username,
      sign
    });

    const result = await requestDigiflazz(agent, body);

    return res.status(200).json({
      success: true,
      data: {
        deposit: result.balance
      }
    });
  } catch (error) {
    // Jangan mencatat URL proxy, kredensial, API key, atau signature ke log.
    console.error("CEK_SALDO_ERROR:", error.message);

    return res.status(502).json({
      success: false,
      message: "Gagal mengambil atau memvalidasi saldo Digiflazz"
    });
  } finally {
    if (agent) agent.destroy();
  }
}
