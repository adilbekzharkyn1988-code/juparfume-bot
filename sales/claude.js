// Claude (Anthropic API) — same contract as gemini.js: returns {reply, event, items, invoice_phone, reason}.
// The structured answer is forced through a single tool call; the large system prompt
// (rules + catalog) is cached, so repeated turns cost a fraction of the input price.
const { warn } = require("./util");

const API = "https://api.anthropic.com/v1/messages";

const TOOL = {
    name: "answer_client",
    description: "Ответ клиенту в WhatsApp и событие по заказу.",
    input_schema: {
        type: "object",
        properties: {
            reply: { type: "string", description: "Текст ответа клиенту в WhatsApp" },
            event: { type: "string", enum: ["none", "paid", "changed", "declined", "handoff", "invoice", "visit"] },
            items: {
                type: "array",
                description: "Только для event=changed: полный новый состав заказа",
                items: {
                    type: "object",
                    properties: {
                        slug: { type: "string" },
                        ml: { type: "integer", enum: [5, 10] },
                        qty: { type: "integer", minimum: 1 },
                    },
                    required: ["slug", "ml", "qty"],
                },
            },
            invoice_phone: { type: "string", description: "Только для event=invoice: другой номер для счёта, если клиент его назвал" },
            reason: { type: "string", description: "Кратко для менеджера: причина отказа или вопрос клиента" },
            delivery_city: { type: "string", description: "Город доставки, как только клиент его назвал (Алматы, Астана…). «самовывоз» — если заберёт сам." },
            delivery_address: { type: "string", description: "Адрес доставки целиком, как только клиент его написал (улица, дом, квартира/подъезд/этаж)" },
            recipient: { type: "string", description: "ФИО получателя, если клиент его написал" },
        },
        required: ["reply", "event"],
    },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529]);

const enabled = () => !!process.env.ANTHROPIC_API_KEY;

/**
 * @param {string} system
 * @param {{role:"user"|"model", text:string}[]} history
 */
async function ask(system, history) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
    const model = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";

    // Anthropic needs strictly alternating roles starting with "user".
    const messages = [];
    for (const m of history) {
        const role = m.role === "model" ? "assistant" : "user";
        const last = messages[messages.length - 1];
        if (last && last.role === role) last.content += "\n" + m.text;
        else messages.push({ role, content: m.text });
    }
    if (!messages.length || messages[0].role !== "user") messages.unshift({ role: "user", content: "(клиент оформил заказ на сайте)" });

    const body = JSON.stringify({
        model,
        max_tokens: 1024,
        temperature: 0.5,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools: [TOOL],
        tool_choice: { type: "tool", name: TOOL.name },
        messages,
    });

    let lastErr;
    for (let i = 0; i < 3; i++) {
        try {
            const res = await fetch(API, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-api-key": key,
                    "anthropic-version": "2023-06-01",
                },
                body,
                signal: AbortSignal.timeout(45_000),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                lastErr = new Error(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim());
                if (!RETRYABLE.has(res.status)) break;
                warn(lastErr.message.slice(0, 160), "→ retrying");
                await sleep(1500 * (i + 1));
                continue;
            }
            const call = (data?.content || []).find((b) => b.type === "tool_use" && b.name === TOOL.name);
            const out = call && call.input;
            if (!out || typeof out.reply !== "string") throw new Error(`${model}: empty reply`);
            return out;
        } catch (e) {
            lastErr = e;
            warn(String(e.message).slice(0, 160), "→ retrying");
            await sleep(1500);
        }
    }
    warn("Claude failed:", lastErr && lastErr.message);
    throw lastErr || new Error("Claude failed");
}

module.exports = { ask, enabled };
