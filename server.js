"use strict";
/**
 * SOS Safety backend - zero dependencies (Node.js 18+ only).
 *  - Serves the website from /public
 *  - GET  /api/police?lat=..&lng=..&radius=..   nearby police stations (OpenStreetMap / Overpass)
 *  - POST /api/sos                              create an alert  -> { id, key, trackUrl }
 *  - POST /api/sos/:id/location                 push live location (needs key)
 *  - POST /api/sos/:id/resolve                  mark alert as safe (needs key)
 *  - GET  /api/sos/:id                          read alert (used by track.html)
 *  - POST /api/device/sos                       endpoint for the hardware band
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------- tiny .env loader ----------
try {
  const envFile = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  envFile.split(/\r?\n/).forEach((line) => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  });
} catch (e) { /* no .env file - fine */ }

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DEVICE_KEY = process.env.DEVICE_KEY || "change-this-secret";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_EVENTS = 500;
const MAX_TRAIL = 300;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

const events = new Map();      // id -> alert
const policeCache = new Map(); // cacheKey -> { time, data }

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-device-key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  });
  res.end(body);
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("Body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (e) { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function validCoords(lat, lng) {
  return typeof lat === "number" && typeof lng === "number" &&
    isFinite(lat) && isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

function cleanContacts(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((c) => String(c).replace(/[^\d+]/g, ""))
    .filter((c) => c.length >= 6 && c.length <= 16)
    .slice(0, 10);
}

function publicView(ev) {
  return {
    id: ev.id,
    name: ev.name,
    source: ev.source,
    status: ev.status,
    createdAt: ev.createdAt,
    updatedAt: ev.updatedAt,
    lat: ev.lat,
    lng: ev.lng,
    accuracy: ev.accuracy,
    trail: ev.trail
  };
}

function baseUrl(req) {
  const proto = req.headers["x-forwarded-proto"] || "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host || ("localhost:" + PORT);
  return proto + "://" + host;
}

function createEvent(data, source) {
  if (events.size >= MAX_EVENTS) {
    const oldest = events.keys().next().value;
    events.delete(oldest);
  }
  const now = Date.now();
  const ev = {
    id: crypto.randomBytes(8).toString("hex"),
    key: crypto.randomBytes(16).toString("hex"),
    name: String(data.name || "Someone").slice(0, 60),
    source,
    status: "active",
    createdAt: now,
    updatedAt: now,
    lat: data.lat,
    lng: data.lng,
    accuracy: typeof data.accuracy === "number" ? data.accuracy : null,
    trail: [{ lat: data.lat, lng: data.lng, t: now }],
    contacts: cleanContacts(data.contacts)
  };
  events.set(ev.id, ev);
  return ev;
}

// ---------- optional Twilio SMS ----------
async function sendSms(contacts, text) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  if (!sid || !token || !from || !contacts.length) return { enabled: false, sent: 0 };
  let sent = 0;
  for (const to of contacts) {
    try {
      const r = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + sid + "/Messages.json", {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(sid + ":" + token).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ To: to, From: from, Body: text }).toString()
      });
      if (r.ok) sent++;
      else console.error("Twilio error for", to, r.status);
    } catch (e) {
      console.error("Twilio request failed:", e.message);
    }
  }
  return { enabled: true, sent };
}

// ---------- police stations (Overpass) ----------
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter"
];

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function findPolice(lat, lng, radius) {
  const key = lat.toFixed(2) + "," + lng.toFixed(2) + "," + radius;
  const cached = policeCache.get(key);
  if (cached && Date.now() - cached.time < 10 * 60 * 1000) return cached.data;

  const query = '[out:json][timeout:20];nwr["amenity"="police"](around:' + radius + "," + lat + "," + lng + ");out center tags 60;";
  let lastErr = null;
  for (const url of OVERPASS_URLS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query),
        signal: AbortSignal.timeout(20000)
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const json = await r.json();
      const stations = (json.elements || [])
        .map((el) => {
          const sLat = el.lat !== undefined ? el.lat : el.center && el.center.lat;
          const sLng = el.lon !== undefined ? el.lon : el.center && el.center.lon;
          if (typeof sLat !== "number" || typeof sLng !== "number") return null;
          const t = el.tags || {};
          return {
            name: t.name || t["name:en"] || "Police Station",
            lat: sLat,
            lng: sLng,
            phone: t.phone || t["contact:phone"] || null,
            address: [t["addr:housenumber"], t["addr:street"], t["addr:city"]].filter(Boolean).join(", ") || null,
            distance: Math.round(haversine(lat, lng, sLat, sLng))
          };
        })
        .filter(Boolean)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 15);
      policeCache.set(key, { time: Date.now(), data: stations });
      return stations;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("Overpass unavailable");
}

// ---------- API router ----------
async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === "OPTIONS") return sendJson(res, 204, {});

  // GET /api/police
  if (req.method === "GET" && p === "/api/police") {
    const lat = parseFloat(url.searchParams.get("lat"));
    const lng = parseFloat(url.searchParams.get("lng"));
    let radius = parseInt(url.searchParams.get("radius"), 10) || 5000;
    radius = Math.min(Math.max(radius, 500), 30000);
    if (!validCoords(lat, lng)) return sendJson(res, 400, { error: "Invalid lat/lng" });
    try {
      const stations = await findPolice(lat, lng, radius);
      return sendJson(res, 200, { stations, radius });
    } catch (e) {
      return sendJson(res, 502, { error: "Police data service unavailable", detail: e.message });
    }
  }

  // POST /api/sos
  if (req.method === "POST" && p === "/api/sos") {
    const body = await readBody(req);
    if (!validCoords(body.lat, body.lng)) return sendJson(res, 400, { error: "Invalid location" });
    const ev = createEvent(body, "web");
    const trackUrl = baseUrl(req) + "/track.html?id=" + ev.id;
    const sms = await sendSms(
      ev.contacts,
      "SOS! " + ev.name + " needs help. Live location: " + trackUrl +
      " | Map: https://maps.google.com/?q=" + ev.lat + "," + ev.lng
    );
    return sendJson(res, 201, { id: ev.id, key: ev.key, trackUrl, sms });
  }

  // POST /api/device/sos  (hardware band)
  if (req.method === "POST" && p === "/api/device/sos") {
    if (req.headers["x-device-key"] !== DEVICE_KEY) return sendJson(res, 401, { error: "Bad device key" });
    const body = await readBody(req);
    if (!validCoords(body.lat, body.lng)) return sendJson(res, 400, { error: "Invalid location" });
    const ev = createEvent({ ...body, name: body.name || body.userId || "Band user" }, "device");
    const trackUrl = baseUrl(req) + "/track.html?id=" + ev.id;
    const sms = await sendSms(ev.contacts, "SOS from safety band: " + ev.name + ". Live location: " + trackUrl);
    return sendJson(res, 201, { id: ev.id, key: ev.key, trackUrl, sms });
  }

  // /api/sos/:id[/action]
  const m = p.match(/^\/api\/sos\/([a-f0-9]{16})(?:\/(location|resolve))?$/);
  if (m) {
    const ev = events.get(m[1]);
    if (!ev) return sendJson(res, 404, { error: "Alert not found" });
    const action = m[2];

    if (req.method === "GET" && !action) return sendJson(res, 200, publicView(ev));

    if (req.method === "POST" && action) {
      const body = await readBody(req);
      if (body.key !== ev.key && req.headers["x-device-key"] !== DEVICE_KEY) {
        return sendJson(res, 403, { error: "Invalid key" });
      }
      if (action === "location") {
        if (!validCoords(body.lat, body.lng)) return sendJson(res, 400, { error: "Invalid location" });
        if (ev.status !== "active") return sendJson(res, 409, { error: "Alert already resolved" });
        const now = Date.now();
        ev.lat = body.lat; ev.lng = body.lng;
        ev.accuracy = typeof body.accuracy === "number" ? body.accuracy : ev.accuracy;
        ev.updatedAt = now;
        ev.trail.push({ lat: body.lat, lng: body.lng, t: now });
        if (ev.trail.length > MAX_TRAIL) ev.trail.shift();
        return sendJson(res, 200, { ok: true });
      }
      if (action === "resolve") {
        ev.status = "resolved";
        ev.updatedAt = Date.now();
        return sendJson(res, 200, { ok: true });
      }
    }
  }

  return sendJson(res, 404, { error: "Not found" });
}

// ---------- static files ----------
function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { rel = "/"; }
  if (rel === "/") rel = "/index.html";
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 400, { error: e.message || "Bad request" });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log("SOS Safety server running:  http://localhost:" + PORT);
  if (DEVICE_KEY === "change-this-secret") console.log("Tip: set DEVICE_KEY in .env before connecting a hardware band.");
});
