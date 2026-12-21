// Gemini API (Google AI Studio key) with a JSON reply schema.
const { warn } = require("./util");

const API = "https://generativelanguage.googleapis.com/v1beta/models";

const SCHEMA = {
    type: "OBJECT",
    properties: {
        reply: { type: "STRING", description: "Текст ответа клиенту в WhatsApp" },
        event: { type: "STRING", enum: ["none", "paid", "changed", "declined", "handoff", "invoice", "visit"] },
        items: {
            type: "ARRAY",
            description: "Только для event=changed: полный новый состав заказа",
            items: {
                type: "OBJECT",
                properties: {
                    slug: { type: "STRING" },
                    ml: { type: "INTEGER" },
                    qty: { type: "INTEGER" },
                },
                required: ["slug", "ml", "qty"],
            },
        },
        invoice_phone: { type: "STRING", description: "Только для event=invoice: другой номер для счёта, если клиент его назвал" },
        reason: { type: "STRING", description: "Кратко для менеджера: причина отказа или вопрос клиента" },
        delivery_city: { type: "STRING", description: "Город доставки, как только клиент его назвал (Алматы, Астана…). «самовывоз» — если заберёт сам." },
        delivery_address: { type: "STRING", description: "Адрес доставки целиком, как только клиент его написал (улица, дом, квартира/подъезд/этаж)" },
        recipient: { type: "STRING", description: "ФИО получателя, если клиент его написал" },
    },
    required: ["reply", "event"],
};

function models() {
    const list = [process.env.GEMINI_MODEL, "gemini-flash-latest", "gemini-2.5-flash", "gemini-flash-lite-latest"].filter(Boolean);
    return [...new Set(list)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Overloaded / rate-limited / temporary server errors: worth another try on another model.
const RETRYABLE = new Set([404, 408, 429, 500, 502, 503, 504]);

/**
 * @param {string} system
 * @param {{role:"user"|"model", text:string}[]} history
 * @returns {Promise<{reply:string,event:string,items?:any[],invoice_phone?:string,reason?:string}>}
 */
async function ask(system, history) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error("GEMINI_API_KEY is not set");

    const body = JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: history.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
        generationConfig: {
            temperature: 0.5,
            maxOutputTokens: 4096,
            responseMimeType: "application/json",
            responseSchema: SCHEMA,
        },
    });

    // Two rounds over the model list, short pause between attempts.
    const attempts = [...models(), ...models()];
    let lastErr;
    for (let i = 0; i < attempts.length; i++) {
        const model = attempts[i];
        try {
            const res = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body,
                signal: AbortSignal.timeout(45_000),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                lastErr = new Error(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim());
                if (!RETRYABLE.has(res.status)) break; // bad key, bad request — no point retrying
                warn(lastErr.message.slice(0, 160), "→ retrying");
                await sleep(i < models().length ? 1500 : 4000);
                continue;
            }
            const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
            const out = JSON.parse(text);
            if (!out || typeof out.reply !== "string") throw new Error(`${model}: empty reply`);
            return out;
        } catch (e) {
            lastErr = e; // timeout, network error or unparsable reply → try the next attempt
            warn(String(e.message).slice(0, 160), "→ retrying");
            await sleep(1500);
        }
    }
    warn("Gemini failed:", lastErr && lastErr.message);
    throw lastErr || new Error("Gemini failed");
}

module.exports = { ask };
