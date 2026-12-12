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
 *                      college's public egress IP(s). IPv4 and IPv6 CIDR are both
 *                      supported (e.g. 203.0.113.0/24 or 2409:40d5:8e:1aaa::/64).
 *                      On an IPv6 network every device gets its own address, so
 *                      list the campus /64 prefix, not one device's full address.
 *                      This is the ONLY place the allowlist lives. Update it
 *                      when the ISP changes the college's public prefix. Never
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
      return json(
        {
          ok: false,
          error: "You are not connected to the college network. Your public IP is " +
            clientIp + ". Ask the admin to add it (or its prefix) to ALLOWED_IPS."
        },
        403,
        cors
      );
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
  const client = String(ip == null ? "" : ip).trim().toLowerCase();
  const rule = String(entry == null ? "" : entry).trim().toLowerCase();
  if (!client || !rule) return false;
  if (rule.indexOf("/") >= 0) return ipInCidr(client, rule);
  if (client.indexOf(":") >= 0 || rule.indexOf(":") >= 0) {
    const a = parseIpv6(client);
    const b = parseIpv6(rule);
    return a != null && b != null && a === b;
  }
  return client === rule;
}

function ipInCidr(ip, cidr) {
  const slash = cidr.indexOf("/");
  if (slash < 0) return false;
  const base = cidr.slice(0, slash);
  const bits = parseInt(cidr.slice(slash + 1), 10);
  if (!Number.isFinite(bits)) return false;
  if (base.indexOf(":") >= 0) return ipv6InCidr(ip, base, bits);
  return ipv4InCidr(ip, base, bits);
}

function ipv4InCidr(ip, base, bits) {
  if (ip.indexOf(":") >= 0) return false;
  const baseInt = ipv4ToInt(base);
  const ipInt = ipv4ToInt(ip);
  if (baseInt == null || ipInt == null || !Number.isFinite(bits) || bits < 0 || bits > 32) {
    return false;
  }
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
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

// Parse an IPv6 address (including "::" compression and IPv4-mapped forms) into
// a BigInt so CIDR prefix matching works for the campus /64 or /56.
function parseIpv6(ip) {
  let s = String(ip == null ? "" : ip).trim().toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s.indexOf(".") >= 0) {
    const lastColon = s.lastIndexOf(":");
    if (lastColon < 0) return null;
    const quad = s.slice(lastColon + 1).split(".");
    if (quad.length !== 4) return null;
    const nums = quad.map((x) => parseInt(x, 10));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = s.slice(0, lastColon + 1) +
      ((nums[0] << 8) | nums[1]).toString(16) + ":" +
      ((nums[2] << 8) | nums[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = head.concat(new Array(missing).fill("0")).concat(tail);
  }
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function ipv6InCidr(ip, base, bits) {
  if (!Number.isFinite(bits) || bits < 0 || bits > 128) return false;
  const addr = parseIpv6(ip);
  const net = parseIpv6(base);
  if (addr == null || net == null) return false;
  if (bits === 0) return true;
  const shift = 128n - BigInt(bits);
  return (addr >> shift) === (net >> shift);
}
