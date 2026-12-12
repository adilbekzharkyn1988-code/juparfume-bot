// Reads recent orders from the Google Sheet through the site's Apps Script.
// Uses a separate read-only key (mode "bot_leads" + BOT_SECRET in Apps Script),
// so the bot never needs the admin login and password.
const { normalizePhone } = require("./util");

async function fetchLeads() {
    const url = process.env.LEADS_ENDPOINT;
    const secret = process.env.LEADS_BOT_SECRET;
    if (!url || !secret) throw new Error("LEADS_ENDPOINT / LEADS_BOT_SECRET are not set");

    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ mode: "bot_leads", secret }),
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

/** Updates this order's row (only items/total/status/comment) via mode "bot_update". */
async function updateLead(id, fields) {
    const url = process.env.LEADS_ENDPOINT;
    const secret = process.env.LEADS_BOT_SECRET;
    if (!url || !secret) throw new Error("LEADS_ENDPOINT / LEADS_BOT_SECRET are not set");
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ mode: "bot_update", secret, id, ...fields }),
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => null);
    if (!data || !data.ok) throw new Error((data && data.error) || `bad response (HTTP ${res.status})`);
}

module.exports.updateLead = updateLead;
