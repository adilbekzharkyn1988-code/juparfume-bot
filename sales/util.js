// Small helpers shared by the sales module.

const log = (...a) => console.log("🛒 [SALES]", ...a);
const warn = (...a) => console.log("⚠️ [SALES]", ...a);

/** Kazakhstan-style phone → digits with country code 7, e.g. "+7 (706) 424-02-44" → "77064240244". */
function normalizePhone(raw) {
    let d = String(raw || "").replace(/\D/g, "");
    if (d.length === 11 && d.startsWith("8")) d = "7" + d.slice(1);
    if (d.length === 10) d = "7" + d;
    return d.length >= 10 && d.length <= 15 ? d : "";
}

/** "77064240244@s.whatsapp.net" or "77064240244:12@s.whatsapp.net" → "77064240244". */
function digitsFromJid(jid) {
    const m = String(jid || "").match(/^(\d+)(?::\d+)?@s\.whatsapp\.net$/);
    return m ? m[1] : "";
}

const money = (n) => `${Math.round(Number(n) || 0).toLocaleString("ru-RU").replace(/ /g, " ")} ₸`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { log, warn, normalizePhone, digitsFromJid, money, sleep };
