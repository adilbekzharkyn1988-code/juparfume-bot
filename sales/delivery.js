// Approximate courier time in Almaty: from the shop (Досмухамедова 52) to the client's address.
// Free services: OpenStreetMap Nominatim (address → coordinates) and the public OSRM router
// (driving time without traffic). Both are fine for a few requests a day; if either fails,
// the bot simply says 30–90 minutes.
const { log, warn } = require("./util");

const UA = "juparfume-bot/1.0 (+https://juparfume.kz)";
const SHOP_ADDRESS = "улица Досмухамедова, 52, Алматы";
const PICKUP_MIN = Number(process.env.DELIVERY_PICKUP_MIN) || 15; // finding a courier + pickup
const TRAFFIC = Number(process.env.DELIVERY_TRAFFIC_FACTOR) || 1.5; // OSRM ignores traffic
const MIN_ETA = 30;
const MAX_ETA = 90;

// Almaty with its suburbs, so a wrong match in another city is ignored.
const inAlmaty = ({ lat, lon }) => lat > 43.05 && lat < 43.45 && lon > 76.65 && lon < 77.25;

let shop = null; // { lat, lon }
let lastGeocodeAt = 0;
const cache = new Map(); // address -> minutes | null

async function geocode(address) {
    // Nominatim allows one request per second.
    const wait = 1100 - (Date.now() - lastGeocodeAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastGeocodeAt = Date.now();
    const q = /алмат|almaty/i.test(address) ? address : `${address}, Алматы`;
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kz&accept-language=ru&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`geocode HTTP ${res.status}`);
    const [hit] = (await res.json()) || [];
    if (!hit) return null;
    const p = { lat: Number(hit.lat), lon: Number(hit.lon) };
    return inAlmaty(p) ? p : null;
}

async function shopPoint() {
    if (shop) return shop;
    const env = String(process.env.SHOP_LATLON || "").split(",").map(Number);
    if (env.length === 2 && env.every(Number.isFinite)) return (shop = { lat: env[0], lon: env[1] });
    shop = await geocode(SHOP_ADDRESS);
    if (shop) log(`delivery: shop at ${shop.lat},${shop.lon}`);
    return shop;
}

async function driveMinutes(a, b) {
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`;
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`route HTTP ${res.status}`);
    const data = await res.json();
    const sec = data?.routes?.[0]?.duration;
    return Number.isFinite(sec) ? sec / 60 : null;
}

/** Minutes after payment, rounded to 5 and kept within 30–90; null if the address was not found. */
async function etaMinutes(address) {
    const key = String(address || "").trim().toLowerCase();
    if (!key) return null;
    if (cache.has(key)) return cache.get(key);
    let eta = null;
    try {
        const from = await shopPoint();
        const to = from && (await geocode(address));
        const drive = to && (await driveMinutes(from, to));
        if (drive != null) {
            eta = Math.ceil((PICKUP_MIN + drive * TRAFFIC) / 5) * 5;
            eta = Math.min(MAX_ETA, Math.max(MIN_ETA, eta));
            log(`delivery: «${address}» → ${Math.round(drive)} min driving → ~${eta} min`);
        } else {
            log(`delivery: «${address}» not found in Almaty`);
        }
    } catch (e) {
        warn("delivery time failed:", e.message);
    }
    cache.set(key, eta);
    return eta;
}

module.exports = { etaMinutes };
