/*
 * RGMCE Attendance - college Wi-Fi gateway (Cloudflare Worker).
 *
 * Purpose: prove that a marking request comes from the college's public
 * internet connection WITHOUT trusting anything the browser says about its
 * SSID, local IP or MAC address.
 *
 * How it works:
 *   1. The browser calls this Worker. Cloudflare sets CF-Connecting-IP to the
 *      real public IP that opened the TCP connection; the browser cannot forge
 *      it.
 *   2. If that public IP matches ALLOWED_IPS (configurable, not assumed
 *      static) and WIFI_TOKEN_SECRET is set, the Worker mints a short-lived,
 *      teacher-bound, single-use token.
 *   3. The token is HMAC-SHA256 signed with WIFI_TOKEN_SECRET. The same secret
 *      is stored in Apps Script Script Properties, so Apps Script can verify
 *      the token server-side. A caller hitting the Apps Script write endpoint
 *      directly cannot produce a valid token, so the Wi-Fi check cannot be
 *      bypassed.
 *
 * Environment variables / secrets (configure in the Cloudflare dashboard or
 * with `wrangler secret put`):
 *   WIFI_TOKEN_SECRET  (required) shared secret, identical to the Apps Script
 *                      Script Property of the same name. Long random value.
 *   ALLOWED_IPS        (required) comma/space/newline separated allowlist of the
 *                      college's public egress IP(s). IPv4 CIDR is supported
 *                      (e.g. 203.0.113.0/24); IPv6 must be listed exactly.
 *                      This is the ONLY place the allowlist lives. Update it
 *                      when the ISP changes the college's public IP. Never
 *                      hard-code a single "static" IP.
 *   TOKEN_TTL_SECONDS  (optional) token lifetime, 30-600, default 120.
 *   ALLOWED_ORIGIN     (optional) CORS origin, default "*". Set this to the
 *                      GitHub Pages origin for defense in depth.
 *
 * Deploy: see DEPLOYMENT.md. Do not set REQUIRE_WIFI=yes until this Worker is
 * deployed, the allowlist is confirmed from campus, and the token flow has been
 * verified end to end.
 */

export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "GET" && request.method !== "POST") {
      return json({ ok: false, error: "Method not allowed." }, 405, cors);
    }

    const secret = env.WIFI_TOKEN_SECRET;
    if (!secret) {
      return json({ ok: false, error: "Wi-Fi verifier is not configured." }, 500, cors);
    }

    const clientIp = request.headers.get("CF-Connecting-IP");
    if (!clientIp) {
      return json({ ok: false, error: "Client IP unavailable." }, 403, cors);
    }

    const allow = String(env.ALLOWED_IPS || "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (allow.length === 0) {
      return json({ ok: false, error: "Wi-Fi allowlist is not configured." }, 500, cors);
    }
    if (!allow.some((entry) => ipMatches(clientIp, entry))) {
      return json({ ok: false, error: "You are not connected to the college network." }, 403, cors);
    }

    let teacherId = "";
    if (request.method === "GET") {
      teacherId = new URL(request.url).searchParams.get("teacherId") || "";
    } else {
      try {
        teacherId = (await request.json()).teacherId || "";
      } catch (e) {
        teacherId = "";
      }
    }
    teacherId = String(teacherId).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,32}$/.test(teacherId)) {
      return json({ ok: false, error: "Invalid Teacher ID." }, 400, cors);
    }

    const ttl = clampTtl(env.TOKEN_TTL_SECONDS);
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      v: 1,
      tid: teacherId,
      ip: clientIp,
      iat: now,
      exp: now + ttl,
      nonce: randomHex(16)
    };
    const payloadB64 = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    const signature = await hmacB64url(payloadB64, secret);

    return json(
      { ok: true, token: payloadB64 + "." + signature, expiresIn: ttl, ip: clientIp },
      200,
      cors
    );
  }
};

function clampTtl(raw) {
  const n = parseInt(raw == null ? "120" : String(raw), 10);
  if (!Number.isFinite(n)) return 120;
  return Math.min(Math.max(n, 30), 600);
}

function json(body, status, headers) {
  const h = Object.assign({ "Content-Type": "application/json" }, headers || {});
  return new Response(JSON.stringify(body), { status, headers: h });
}

async function hmacB64url(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return b64urlEncode(new Uint8Array(sig));
}

function b64urlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomHex(byteLen) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
  return out;
}

function ipMatches(ip, entry) {
  if (entry.indexOf("/") >= 0) {
    return ipv4InCidr(ip, entry);
  }
  return String(ip).trim().toLowerCase() === entry.toLowerCase();
}

function ipv4InCidr(ip, cidr) {
  const parts = cidr.split("/");
  if (parts.length !== 2) return false;
  const base = ipv4ToInt(parts[0]);
  const ipInt = ipv4ToInt(ip);
  const bits = parseInt(parts[1], 10);
  if (base == null || ipInt == null || !Number.isFinite(bits) || bits < 0 || bits > 32) {
    return false;
  }
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

function ipv4ToInt(ip) {
  if (typeof ip !== "string") return null;
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const n = parseInt(parts[i], 10);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}
