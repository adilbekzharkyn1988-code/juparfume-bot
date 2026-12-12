// Gemini API (Google AI Studio key) with a JSON reply schema.
const { warn } = require("./util");

const API = "https://generativelanguage.googleapis.com/v1beta/models";

const SCHEMA = {
    type: "OBJECT",
    properties: {
        reply: { type: "STRING", description: "Текст ответа клиенту в WhatsApp" },
        event: { type: "STRING", enum: ["none", "paid", "changed", "declined", "handoff"] },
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
        pay_link: { type: "BOOLEAN", description: "Добавить к ответу ссылку на оплату" },
        reason: { type: "STRING", description: "Кратко для менеджера: причина отказа или вопрос клиента" },
    },
    required: ["reply", "event", "pay_link"],
};

function models() {
    const list = [process.env.GEMINI_MODEL, "gemini-flash-latest", "gemini-2.5-flash"].filter(Boolean);
    return [...new Set(list)];
}

/**
 * @param {string} system
 * @param {{role:"user"|"model", text:string}[]} history
 * @returns {Promise<{reply:string,event:string,items?:any[],pay_link:boolean,reason?:string}>}
 */
async function ask(system, history) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error("GEMINI_API_KEY is not set");

    const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents: history.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
        generationConfig: {
            temperature: 0.5,
            maxOutputTokens: 4096,
            responseMimeType: "application/json",
            responseSchema: SCHEMA,
        },
    };

    let lastErr;
    for (const model of models()) {
        try {
            const res = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(60_000),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                lastErr = new Error(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim());
                // Unknown/retired model name → try the next one; other errors are final.
                if (res.status === 404) continue;
                throw lastErr;
            }
            const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
            const out = JSON.parse(text);
            if (!out || typeof out.reply !== "string") throw new Error(`${model}: empty reply`);
            return out;
        } catch (e) {
            lastErr = e;
            if (!/HTTP 404/.test(String(e.message))) break;
        }
    }
    warn("Gemini failed:", lastErr && lastErr.message);
    throw lastErr || new Error("Gemini failed");
}

module.exports = { ask };
