const crypto = require("node:crypto");
const https = require("node:https");

const DIGIFLAZZ_ENDPOINT = "https://api.digiflazz.com/v1/transaction";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function requiredString(value, fieldName) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${fieldName} tidak valid atau kosong`);
  }

  const normalized = value.trim();

  // Reject control characters that could corrupt identifiers or logs.
  if (/[\u0000-\u001F\u007F]/.test(normalized)) {
    throw new Error(`${fieldName} mengandung karakter yang tidak valid`);
  }

  return normalized;
}

function getConfig() {
  const username = requiredString(
    process.env.DIGIFLAZZ_USERNAME,
    "DIGIFLAZZ_USERNAME"
  );
  const apiKey = requiredString(
    process.env.DIGIFLAZZ_PROD_KEY,
    "DIGIFLAZZ_PROD_KEY"
  );
  const proxyUrl = requiredString(
    process.env.DIGIFLAZZ_PROXY_URL,
    "DIGIFLAZZ_PROXY_URL"
  );

  let parsedProxy;

  try {
    parsedProxy = new URL(proxyUrl);
  } catch {
    throw new Error("Format URL proxy Digiflazz tidak valid");
  }

  if (
    !["http:", "https:"].includes(parsedProxy.protocol) ||
    !parsedProxy.hostname
  ) {
    throw new Error("URL proxy Digiflazz harus menggunakan HTTP/HTTPS yang valid");
  }

  return { username, apiKey, proxyUrl };
}

function buildPayload(order, config) {
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    throw new Error("Data pesanan Digiflazz tidak valid");
  }

  const orderId = requiredString(order.order_id, "order_id");
  const sku = requiredString(order.sku, "sku");
  const customerNo = requiredString(order.customer_no, "customer_no");

  const sign = crypto
    .createHash("md5")
    .update(config.username + config.apiKey + orderId, "utf8")
    .digest("hex");

  return {
    orderId,
    sku,
    customerNo,
    body: JSON.stringify({
      username: config.username,
      buyer_sku_code: sku,
      customer_no: customerNo,
      ref_id: orderId,
      sign,
      testing: false
    })
  };
}

function createProxyAgent(proxyUrl) {
  // https.Agent({ proxyEnv }) is supported from Node.js 24.5.0.
  // Fail closed on older runtimes: never send a Digiflazz transaction
  // directly if the configured proxy cannot be applied.
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supportsProxyEnv =
    Number.isInteger(major) &&
    Number.isInteger(minor) &&
    (major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21));

  if (!supportsProxyEnv) {
    throw new Error(
      `Runtime Node.js ${process.versions.node} belum mendukung proxyEnv; diperlukan Node.js 24.5.0+ atau 22.21.0+`
    );
  }

  return new https.Agent({
    proxyEnv: {
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl
    }
  });
}

function requestDigiflazz(payload, agent) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;

      if (timer) clearTimeout(timer);

      if (error) reject(error);
      else resolve(result);
    };

    const request = https.request(
      DIGIFLAZZ_ENDPOINT,
      {
        method: "POST",
        agent,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      },
      (response) => {
        let body = "";
        let receivedBytes = 0;
        let tooLarge = false;

        response.setEncoding("utf8");

        response.on("data", (chunk) => {
          if (tooLarge) return;

          receivedBytes += Buffer.byteLength(chunk, "utf8");

          if (receivedBytes > MAX_RESPONSE_BYTES) {
            tooLarge = true;
            response.destroy(
              new Error("Respons Digiflazz melebihi batas 1 MB")
            );
            return;
          }

          body += chunk;
        });

        response.on("end", () => {
          if (tooLarge) return;

          let data;
          try {
            data = body ? JSON.parse(body) : null;
          } catch {
            return finish(
              new Error("Respons Digiflazz bukan JSON yang valid")
            );
          }

          if (!data || typeof data !== "object" || Array.isArray(data)) {
            return finish(
              new Error("Respons Digiflazz kosong atau berformat tidak valid")
            );
          }

          finish(null, {
            statusCode: response.statusCode || 0,
            data
          });
        });

        response.on("aborted", () => {
          finish(new Error("Respons Digiflazz terputus sebelum selesai"));
        });

        response.on("error", (error) => finish(error));
      }
    );

    timer = setTimeout(() => {
      request.destroy(
        new Error("Koneksi Digiflazz timeout 30 detik; hasil transaksi belum pasti")
      );
    }, REQUEST_TIMEOUT_MS);

    request.on("error", (error) => finish(error));

    request.write(payload);
    request.end();
  });
}

function validateResponse(response, expected) {
  if (
    !Number.isInteger(response.statusCode) ||
    response.statusCode < 200 ||
    response.statusCode >= 300
  ) {
    const message =
      response.data?.data?.message ||
      response.data?.message ||
      `HTTP ${response.statusCode || "unknown"}`;

    throw new Error(`Gagal menghubungi Digiflazz: ${message}`);
  }

  const result = response.data?.data;

  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    typeof result.status !== "string"
  ) {
    throw new Error("Format respons transaksi Digiflazz tidak valid");
  }

  // Correlation identifiers must be present and match this exact order.
  // A missing/mismatched identifier is treated as uncertain, never as success.
  if (
    typeof result.ref_id !== "string" ||
    result.ref_id.trim() !== expected.orderId
  ) {
    throw new Error("Referensi transaksi Digiflazz tidak ada atau tidak cocok");
  }

  if (
    typeof result.buyer_sku_code !== "string" ||
    result.buyer_sku_code.trim() !== expected.sku
  ) {
    throw new Error("SKU pada respons Digiflazz tidak ada atau tidak cocok");
  }

  if (
    typeof result.customer_no !== "string" ||
    result.customer_no.trim() !== expected.customerNo
  ) {
    throw new Error("Nomor pelanggan pada respons Digiflazz tidak ada atau tidak cocok");
  }

  const status = result.status.trim().toLowerCase();

  if (!["sukses", "gagal", "pending"].includes(status)) {
    throw new Error("Status respons Digiflazz tidak dikenali");
  }

  return result;
}

async function sendDigiflazz(order) {
  const config = getConfig();
  const transaction = buildPayload(order, config);
  const agent = createProxyAgent(config.proxyUrl);

  try {
    const response = await requestDigiflazz(transaction.body, agent);

    return validateResponse(response, {
      orderId: transaction.orderId,
      sku: transaction.sku,
      customerNo: transaction.customerNo
    });
  } finally {
    // Always release sockets. There is deliberately no automatic retry:
    // a timeout/network failure may mean Digiflazz has already accepted it.
    agent.destroy();
  }
}

module.exports = sendDigiflazz;

                             
