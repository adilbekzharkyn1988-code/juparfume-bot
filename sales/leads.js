// Reads orders from the Google Sheet through the site's Apps Script (mode "leads").
const { normalizePhone } = require("./util");

async function fetchLeads() {
    const url = process.env.LEADS_ENDPOINT;
    const login = process.env.LEADS_ADMIN_LOGIN;
    const password = process.env.LEADS_ADMIN_PASSWORD;
    if (!url || !login || !password) throw new Error("LEADS_ENDPOINT / LEADS_ADMIN_LOGIN / LEADS_ADMIN_PASSWORD are not set");

    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ mode: "leads", login, password }),
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => null);
    if (!data || !data.ok || !Array.isArray(data.leads)) {
        throw new Error((data && data.error) || `bad response (HTTP ${res.status})`);
    }
    return data.leads
        .filter((l) => l && l.id)
        .map((l) => ({
            id: String(l.id),
            createdAt: new Date(l.createdAt).getTime() || 0,
            name: String(l.name || "").trim(),
            phone: normalizePhone(l.phone),
            items: String(l.items || ""),
            total: Number(l.total) || 0,
            status: String(l.status || ""),
            comment: String(l.comment || ""),
        }));
}

module.exports = { fetchLeads };
