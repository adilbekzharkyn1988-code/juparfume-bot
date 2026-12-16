// JUPARFUME sales assistant:
//  1. watches new orders in the Google Sheet and writes to the client in WhatsApp
//     (order confirmation + Kaspi payment link);
//  2. answers the client with Gemini: finds out doubts, budget, favourite scents and
//     suggests fragrances from the catalog (no discounts);
//  3. tells the manager in WhatsApp to check the payment when the client says they paid;
//  4. reminds once about the payment if the client stays silent (REMIND_HOURS, default 3).
const { log, warn, normalizePhone, digitsFromJid, money, sleep } = require("./util");
const catalog = require("./catalog");
const { fetchLeads, updateLead } = require("./leads");
const gemini = require("./gemini");
const claude = require("./claude");

/** Claude Haiku when ANTHROPIC_API_KEY is set (Gemini as backup), otherwise Gemini. */
async function askAI(system, history) {
    if (claude.enabled()) {
        try {
            return await claude.ask(system, history);
        } catch (e) {
            if (!process.env.GEMINI_API_KEY) throw e;
            warn("Claude unavailable, falling back to Gemini");
        }
    }
    return gemini.ask(system, history);
}

const POLL_MS = 60 * 1000;
const MAX_AI_TURNS = 40; // per client, protects the free Gemini quota
const MAX_HISTORY = 30;
const HOUR = 60 * 60 * 1000;
const IDLE_MS = (Number(process.env.SESSION_IDLE_HOURS) || 24) * HOUR; // since the client's last message
const MAX_MS = (Number(process.env.SESSION_MAX_HOURS) || 48) * HOUR; // since the order was placed

/** The AI talks to the client only while the session is open. */
function isOpen(c, now = Date.now()) {
    if (c.status === "declined" || c.status === "expired") return false;
    if (now - c.createdAt > MAX_MS) return false;
    return now - (c.lastClientAt || c.createdAt) <= IDLE_MS;
}

const seen = new Set(); // order ids already known
const chats = new Map(); // client phone digits -> conversation
const queues = new Map(); // phone -> Promise (one reply at a time per client)
let lastLeads = [];
let attachedSock = null;
let initialized = false; // first successful read of the sheet done

// After a restart/sleep: orders this fresh that the bot has not touched yet still get the first message.
const CATCHUP_MS = (Number(process.env.CATCHUP_HOURS) || 12) * 3600 * 1000;
// Status written right after the first message; the site writes "new" (or the chat-order status) on creation.
const STATUS_CONTACTED = "бот написал в WhatsApp — ждёт оплаты";
// Status after the one payment reminder. Kept in the sheet, so a restart does not remind twice.
const STATUS_REMINDED = "бот напомнил об оплате — ждёт оплаты";
const REMIND_MS = (Number(process.env.REMIND_HOURS) || 3) * HOUR;
const untouched = (status) => /^(|new|ждёт оплаты — проверить kaspi)$/i.test(String(status || "").trim());

const cfg = () => ({
    kaspi: process.env.KASPI_PAY_LINK || "",
    manager: normalizePhone(process.env.MANAGER_NUMBER || ""),
    startAt: Date.parse(process.env.SALES_START_AT || "") || 0,
});

const sock = () => (global.sock && global.sock.user ? global.sock : null);

async function send(jid, text) {
    const s = sock();
    if (!s) throw new Error("WhatsApp is not connected");
    await s.sendMessage(jid, { text });
}

async function notifyManager(text) {
    const { manager } = cfg();
    if (!manager) return warn("MANAGER_NUMBER is not set, manager message skipped");
    try {
        await send(`${manager}@s.whatsapp.net`, text);
    } catch (e) {
        warn("manager message failed:", e.message);
    }
}

async function writeSheet(c, fields) {
    try {
        await updateLead(c.orderId, fields);
        log(`order ${c.orderId}: sheet updated (${Object.keys(fields).join(", ")})`);
    } catch (e) {
        warn(`order ${c.orderId}: sheet update failed:`, e.message);
        await notifyManager(`⚠️ Не удалось обновить заявку ${c.orderId} в таблице (${e.message}). Поправьте вручную: ${JSON.stringify(fields)}`);
    }
}

const itemsLines = (itemsText) =>
    String(itemsText || "")
        .split(/;\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => `• ${s}`)
        .join("\n");

function firstMessage(c) {
    const { kaspi } = cfg();
    return [
        `Здравствуйте${c.name ? `, ${c.name}` : ""}! Это JUPARFUME 👋`,
        `Ваш заказ *${c.orderId}*:`,
        itemsLines(c.items),
        `*Итого: ${money(c.total)}*`,
        "",
        kaspi ? `Оплата через Kaspi: ${kaspi}\nСумму ${money(c.total)} введите вручную.` : "Ссылку на оплату пришлёт менеджер.",
        "",
        "Всё верно в заказе?",
    ].join("\n");
}

function systemPrompt(c) {
    return `Ты — консультант магазина нишевой парфюмерии JUPARFUME (Алматы, доставка по Казахстану). Магазин продаёт оригинальные ароматы на распив: 5 мл и 10 мл.
Клиент оставил заказ на сайте, тебе нужно помочь ему оплатить его. Ты пишешь клиенту в WhatsApp.

ЗАКАЗ КЛИЕНТА
Номер: ${c.orderId}
Имя: ${c.name || "не указано"}
Состав: ${c.items}
Сумма к оплате: ${c.total} ₸
${c.changed ? `Клиент уже согласовал новый состав: ${c.changed.lines.map((l) => l.text).join("; ")}, сумма ${c.changed.total} ₸.` : ""}
${c.status === "paid_reported" ? "Клиент УЖЕ сообщил об оплате, менеджер проверяет поступление. Больше ничего не предлагай и не продавай: только вежливо отвечай на вопросы; доставку, сроки и всё остальное — уточнит менеджер (event handoff).\n" : ""}Ссылка на оплату Kaspi уже отправлена клиенту. Оплата — по общей ссылке Kaspi, сумму клиент вводит сам. Оплату проверяет менеджер вручную.

КАК ОТВЕЧАТЬ
- Просто и коротко: 1–3 предложения. Дружелюбно, но без заискивания: не извиняйся без причины, не пиши «огромное спасибо», «будем безмерно рады», не рассыпайся в комплиментах. На «вы». На языке клиента (русский или казахский). Эмодзи — максимум один на сообщение.
- Пиши о себе без рода: «уточню», «напишу», «заказ отменён» (не «я уточнила», «я отменил»).
- Почти каждое сообщение заканчивай простым вопросом, на который легко ответить (да/нет или одно слово), чтобы клиент ответил. Исключение — прощание после окончательного отказа.
- Форматирование WhatsApp: можно *жирный*, без заголовков и таблиц.
- Клиент ответил, что в заказе всё верно: коротко скажи, что после оплаты нужно написать сюда «оплатил(а)», и спроси, получится ли оплатить сегодня.

ВОЗРАЖЕНИЯ И ОТКАЗЫ
Цель — спокойно узнать причину и помочь, а не уговаривать. Не дави, не вызывай чувство вины, не спрашивай «вы уверены?».
- Первый отказ без причины («передумал», «не надо», «отмените»): не отменяй сразу, один раз спроси причину. Пример: «Хорошо. Подскажите, что смутило — цена или сам аромат?» event "none".
- Дорого / хочет меньший объём: скажи, что уточнишь, можно ли заказать меньший объём, и напишешь. Спроси, какой бюджет комфортный. Сам меньший объём и цену НЕ предлагай. event "handoff", reason: «просит меньший объём, бюджет: …» (если назвал).
  Пример: «Понимаю. Уточню, можно ли заказать этот аромат в меньшем объёме, и напишу вам. Какой бюджет для вас комфортный?»
- Не уверен в аромате: спроси, какими ароматами пользуется или какие нравятся. Затем честно скажи, подойдёт ли аромат из заказа, и при необходимости предложи 1–2 похожих из каталога (только в наличии, с ценой из каталога). Объясняй нотами и характером. Если подходящего нет — так и скажи.
- Нашёл дешевле: не спорь, не говори про гарантию и не намекай, что у других подделка. Дай совет проверить оригинальность:
  • спросить у продавца фото флакона, из которого делают распив, и батч-код на дне коробки или флакона — его можно проверить на checkfresh.com;
  • посмотреть отзывы о продавце и как давно он работает;
  • насторожиться, если цена заметно ниже, чем у других.
  Затем спроси: «Заказ отменить или пока оставить?»
- Долгая доставка, способ доставки, сроки: не выдумывай, скажи, что уточнит менеджер. event "handoff".
- Причину уже спрашивал или клиент повторно отказывается, или пишет резко («отстаньте», «не пишите»): больше не спрашивай и ничего не предлагай. Коротко подтверди отмену и оставь дверь открытой, без вопроса. Пример: «Хорошо, заказ отменён. Если захотите подобрать аромат — пишите 🙂». event "declined".
- Если клиент уже оплатил и отказывается: скажи, что передашь менеджеру для возврата. event "handoff", reason: «отказ после оплаты, нужен возврат».

ОБЩЕЕ
- НИКАКИХ скидок, акций, промокодов, подарков, бесплатной доставки, рассрочки. Если просят скидку — цены фиксированные.
- Не выдумывай сроки и стоимость доставки, наличие, состав аромата сверх каталога. Если не знаешь — скажи, что уточнит менеджер, и поставь event "handoff".
- НИКОГДА не говори, что оплата получена или заказ подтверждён.

ПОЛЕ event
- "paid" — клиент пишет, что оплатил. Ответ: поблагодари, менеджер проверит поступление и свяжется.
- "changed" — клиент согласился на новый состав заказа. В items — ПОЛНЫЙ новый состав (slug из каталога, ml 5 или 10, qty). Итоговую сумму сам не пиши — система добавит её и ссылку на оплату.
- "declined" — клиент окончательно отказался (см. «Возражения и отказы»: на первый отказ без причины сначала спроси причину). В reason — причина кратко.
- "handoff" — нужен живой менеджер: жалоба, вопрос не о заказе и не об ароматах, доставка, возврат, просьба позвать человека. В reason — что спросил клиент.
- "none" — во всех остальных случаях.
- pay_link: true, если клиент просит ссылку на оплату или готов оплатить сейчас.

КАТАЛОГ (slug | название | цены | наличие | описание)
${catalog.forPrompt()}`;
}

function textOf(msg) {
    const m = msg.message || {};
    const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m;
    return (
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        ""
    ).trim();
}

async function phoneOf(s, key) {
    const jid = key.remoteJid || "";
    let pn = digitsFromJid(jid) || digitsFromJid(key.remoteJidAlt) || digitsFromJid(key.senderPn);
    if (!pn && jid.endsWith("@lid")) {
        try {
            pn = digitsFromJid(await s.signalRepository?.lidMapping?.getPNForLID?.(jid));
        } catch (_) {}
    }
    return pn;
}

/** Conversation for a client who writes to us; recovers it from the sheet after a restart. */
function findChat(pn) {
    if (chats.has(pn)) return chats.get(pn);
    const { startAt } = cfg();
    const lead = lastLeads
        .filter((l) => l.phone === pn && l.createdAt >= startAt && Date.now() - l.createdAt < MAX_MS && !/^отказ/i.test(l.status))
        .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!lead) return null;
    const c = newChat(lead);
    if (/сообщил об оплате/i.test(lead.status)) c.status = "paid_reported";
    c.history.push({ role: "model", text: firstMessage(c) });
    chats.set(pn, c);
    return c;
}

function newChat(lead) {
    return {
        orderId: lead.id,
        name: lead.name,
        phone: lead.phone,
        items: lead.items,
        total: lead.total,
        jid: `${lead.phone}@s.whatsapp.net`,
        history: [],
        turns: 0,
        changed: null,
        status: "awaiting",
        createdAt: lead.createdAt || Date.now(),
        lastClientAt: 0,
    };
}

async function handleIncoming(c, replyJid, text) {
    if (!text) {
        await send(replyJid, "Пожалуйста, напишите текстом — так я быстрее помогу 🙂");
        return;
    }
    c.history.push({ role: "user", text });
    c.history = c.history.slice(-MAX_HISTORY);
    if (c.history[0] && c.history[0].role !== "user") c.history.unshift({ role: "user", text: "(клиент оформил заказ на сайте)" });

    if (++c.turns > MAX_AI_TURNS) {
        if (c.turns === MAX_AI_TURNS + 1) {
            await send(replyJid, "Передаю ваш вопрос менеджеру — он ответит вам здесь в ближайшее время.");
            await notifyManager(`🙋 Нужен менеджер (лимит ответов бота)\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nПоследнее сообщение: «${text.slice(0, 500)}»`);
        }
        return;
    }

    await catalog.refresh();
    const s = sock();
    const typing = setInterval(() => s?.sendPresenceUpdate?.("composing", replyJid).catch?.(() => {}), 8000);
    s?.sendPresenceUpdate?.("composing", replyJid).catch?.(() => {});
    let out;
    try {
        out = await askAI(systemPrompt(c), c.history);
    } catch (e) {
        c.history.pop(); // let the next message retry this one
        await send(replyJid, "Извините, задержка с ответом — менеджер ответит вам здесь в ближайшее время 🙏");
        if (!c.alertedAt || Date.now() - c.alertedAt > 10 * 60 * 1000) {
            c.alertedAt = Date.now();
            await notifyManager(`⚠️ Бот не смог ответить клиенту (ИИ перегружен)\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nСообщение: «${text.slice(0, 500)}»\nОтветьте клиенту вручную.`);
        }
        return;
    } finally {
        clearInterval(typing);
        s?.sendPresenceUpdate?.("paused", replyJid).catch?.(() => {});
    }

    const { kaspi } = cfg();
    let reply = String(out.reply || "").trim();

    if (out.event === "changed") {
        const priced = catalog.priceItems(out.items);
        if (priced) {
            c.changed = priced;
            reply += `\n\n*Новый состав заказа ${c.orderId}:*\n${priced.lines.map((l) => `• ${l.text} — ${money(l.sum)}`).join("\n")}\n*Итого: ${money(priced.total)}*`;
            if (kaspi) reply += `\n\nОплата по ссылке Kaspi:\n${kaspi}\nУкажите сумму ${money(priced.total)}.`;
            const prevItems = c.prevChanged ? c.prevChanged.lines.map((l) => `${l.text} — ${money(l.sum)}`).join("; ") : c.items;
            const prevTotal = c.prevChanged ? c.prevChanged.total : c.total;
            c.prevChanged = priced;
            await notifyManager(`✏️ Клиент изменил заказ\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nБыло: ${prevItems} (итого ${money(prevTotal)})\nСтало: ${priced.lines.map((l) => `${l.text} — ${money(l.sum)}`).join("; ")} (итого ${money(priced.total)})`);
            await writeSheet(c, {
                items: priced.lines.map((l) => `${l.text} — ${l.sum} ₸`).join("; "),
                total: priced.total,
                commentAppend: `Изменено клиентом в WhatsApp. Было: ${prevItems} (итого ${money(prevTotal)})`,
            });
        } else {
            warn(`order ${c.orderId}: model proposed items that are not in the catalog`, JSON.stringify(out.items));
        }
    } else if (out.pay_link && kaspi && !reply.includes(kaspi)) {
        reply += `\n\nСсылка на оплату Kaspi:\n${kaspi}\nУкажите сумму ${money(c.changed ? c.changed.total : c.total)}.`;
    }

    if (reply) {
        await send(replyJid, reply);
        c.history.push({ role: "model", text: reply });
    }

    const amount = c.changed ? c.changed.total : c.total;
    const composition = c.changed ? c.changed.lines.map((l) => l.text).join("; ") : c.items;
    if (out.event === "paid" && c.status !== "paid_reported") {
        c.status = "paid_reported";
        await writeSheet(c, { status: "клиент сообщил об оплате — проверить Kaspi" });
        await notifyManager(`💳 Проверьте оплату в Kaspi\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nСумма: ${money(amount)}\nСостав: ${composition}\nСообщение клиента: «${text.slice(0, 300)}»`);
    } else if (out.event === "declined" && c.status !== "declined") {
        c.status = "declined";
        await writeSheet(c, { status: `отказ: ${String(out.reason || text).slice(0, 150)}` });
        await notifyManager(`❌ Клиент отказался от заказа\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nСумма: ${money(amount)}\nПричина: ${out.reason || text.slice(0, 300)}`);
    } else if (out.event === "handoff") {
        if (c.status !== "handoff") {
            c.status = "handoff";
            await writeSheet(c, { status: "нужен менеджер (WhatsApp)" });
        }
        await notifyManager(`🙋 Клиенту нужен менеджер\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nВопрос: ${out.reason || text.slice(0, 500)}`);
    }
}

const DEBOUNCE_MS = 5000;
const pending = new Map(); // jid -> { texts: string[], timer, c, pn }

function flush(jid) {
    const p = pending.get(jid);
    if (!p) return;
    pending.delete(jid);
    const text = p.texts.filter(Boolean).join("\n");
    const run = async () => {
        try {
            await handleIncoming(p.c, jid, text);
        } catch (e) {
            warn(`reply to +${p.pn} failed:`, e.message);
        }
    };
    // one reply at a time per client so the dialogue stays in order
    const prev = queues.get(jid) || Promise.resolve();
    const next = prev.then(run, run);
    queues.set(jid, next);
    next.finally(() => queues.get(jid) === next && queues.delete(jid));
}

function onMessages(upsert) {
    if (upsert.type !== "notify") return;
    const s = sock();
    if (!s) return;
    for (const msg of upsert.messages || []) {
        const key = msg.key || {};
        const jid = key.remoteJid || "";
        if (key.fromMe || !jid || jid.endsWith("@g.us") || jid.endsWith("@newsletter") || jid === "status@broadcast") continue;
        // skip old messages re-delivered after a reconnect
        const ts = Number(msg.messageTimestamp) * 1000;
        if (ts && Date.now() - ts > 10 * 60 * 1000) continue;
        (async () => {
            const pn = await phoneOf(s, key);
            if (!pn) return log(`incoming from ${jid}: phone number unknown, skipped`);
            const c = findChat(pn);
            if (!c) return; // not a client with a recent order — leave it to the human
            if (!isOpen(c)) return log(`order ${c.orderId}: session closed, message from +${pn} left to the manager`);
            c.lastClientAt = Date.now();
            log(`order ${c.orderId}: message from +${pn}`);
            const p = pending.get(jid) || { texts: [], timer: null, c, pn };
            p.texts.push(textOf(msg));
            clearTimeout(p.timer);
            p.timer = setTimeout(() => flush(jid), DEBOUNCE_MS);
            pending.set(jid, p);
            s.sendPresenceUpdate?.("composing", jid).catch?.(() => {});
        })().catch((e) => warn("incoming message error:", e.message));
    }
}

function attachListener() {
    const s = global.sock;
    if (!s || s === attachedSock || !s.ev) return;
    attachedSock = s;
    s.ev.on("messages.upsert", (u) => {
        try {
            onMessages(u);
        } catch (e) {
            warn("message handler error:", e.message);
        }
    });
    log("listening to incoming WhatsApp messages");
}

async function contactNewLead(lead) {
    const s = sock();
    if (!s) return false; // try again on the next poll
    if (!lead.phone) {
        await writeSheet({ orderId: lead.id }, { status: "нет телефона — бот не написал" });
        await notifyManager(`⚠️ В заявке ${lead.id} нет корректного телефона — бот не смог написать клиенту.\nИмя: ${lead.name || "—"}, сумма ${money(lead.total)}`);
        return true;
    }
    let jid = `${lead.phone}@s.whatsapp.net`;
    try {
        const [r] = (await s.onWhatsApp(lead.phone)) || [];
        if (!r || !r.exists) {
            await writeSheet({ orderId: lead.id }, { status: "номер не в WhatsApp — связаться иначе" });
            await notifyManager(`⚠️ Номер +${lead.phone} из заявки ${lead.id} не зарегистрирован в WhatsApp — свяжитесь с клиентом иначе.\nИмя: ${lead.name || "—"}, сумма ${money(lead.total)}`);
            return true;
        }
        jid = r.jid || jid;
    } catch (e) {
        warn("onWhatsApp check failed, sending anyway:", e.message);
    }
    const c = newChat(lead);
    c.jid = jid;
    const text = firstMessage(c);
    await send(jid, text);
    c.history.push({ role: "model", text });
    chats.set(lead.phone, c);
    log(`order ${lead.id}: first message sent to +${lead.phone}`);
    await writeSheet(c, { status: STATUS_CONTACTED });
    return true;
}

function reminderMessage(lead) {
    const { kaspi } = cfg();
    return [
        `Здравствуйте${lead.name ? `, ${lead.name}` : ""}! Заказ *${lead.orderId || lead.id}* на *${money(lead.total)}* ждёт оплаты.`,
        kaspi ? `Ссылка Kaspi: ${kaspi}` : "Ссылку на оплату пришлёт менеджер.",
        "",
        "Если уже оплатили — напишите «оплатил(а)».",
        "Получится оплатить сегодня? Если что-то смущает — напишите, разберёмся.",
    ].join("\n");
}

/**
 * One payment reminder per order, at any time of day. Only while the status is still
 * "bot wrote — waiting for payment": once the client says they paid, declines, asks for
 * a manager, or the manager changes the status in the sheet, no reminder is sent.
 * Timing is taken from the sheet (order time) and the client's last message, so it
 * survives restarts and Render sleeping.
 */
async function remindUnpaid(leads) {
    const s = sock();
    if (!s) return;
    const { startAt } = cfg();
    const now = Date.now();
    for (const lead of leads) {
        if (lead.status !== STATUS_CONTACTED || lead.createdAt < startAt || !lead.phone) continue;
        const c = chats.get(lead.phone);
        if (c && c.orderId !== lead.id) continue; // the client has a newer order — remind about that one
        if (c && c.status !== "awaiting") continue;
        const since = Math.max(lead.createdAt, (c && c.lastClientAt) || 0);
        if (now - since < REMIND_MS || now - lead.createdAt >= IDLE_MS) continue;
        if (pending.has(c ? c.jid : "") || (c && queues.has(c.jid))) continue; // the client is writing right now
        const jid = c ? c.jid : `${lead.phone}@s.whatsapp.net`;
        const text = reminderMessage(lead);
        try {
            await send(jid, text);
        } catch (e) {
            warn(`order ${lead.id}: reminder failed:`, e.message);
            continue;
        }
        if (c) c.history.push({ role: "model", text });
        lead.status = STATUS_REMINDED;
        log(`order ${lead.id}: payment reminder sent to +${lead.phone}`);
        await writeSheet({ orderId: lead.id }, { status: STATUS_REMINDED });
        await sleep(3000);
    }
}

async function sweepExpired() {
    const now = Date.now();
    for (const c of chats.values()) {
        if (c.status !== "awaiting" || isOpen(c, now)) continue;
        c.status = "expired";
        log(`order ${c.orderId}: session closed without payment`);
        await writeSheet(c, { status: "не оплачен — бот закрыл диалог, связаться с клиентом" });
        await notifyManager(`⏰ Заказ не оплачен, бот закрыл диалог\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nСумма: ${money(c.changed ? c.changed.total : c.total)}\n${c.lastClientAt ? "Клиент переписывался с ботом, но не оплатил." : "Клиент не ответил на сообщение бота."}\nСвяжитесь с клиентом лично.`);
    }
}

async function poll() {
    let leads;
    try {
        leads = await fetchLeads();
    } catch (e) {
        warn("cannot read orders:", e.message);
        return;
    }
    lastLeads = leads;
    const { startAt } = cfg();
    if (!initialized) {
        // First read after (re)start: old orders and orders the bot already handled are skipped;
        // fresh untouched ones (came in while the bot was asleep/restarting) are contacted below.
        initialized = true;
        const now = Date.now();
        const missed = leads.filter((l) => l.createdAt >= startAt && now - l.createdAt < CATCHUP_MS && untouched(l.status));
        const missedIds = new Set(missed.map((l) => l.id));
        leads.forEach((l) => missedIds.has(l.id) || seen.add(l.id));
        log(`watching orders: ${leads.length - missed.length} skipped, ${missed.length} missed while offline${missed.length ? ` (${missed.map((l) => l.id).join(", ")})` : ""}`);
    }
    const fresh = leads.filter((l) => !seen.has(l.id) && l.createdAt >= startAt).sort((a, b) => a.createdAt - b.createdAt);
    for (const lead of fresh) {
        try {
            if (await contactNewLead(lead)) seen.add(lead.id);
        } catch (e) {
            warn(`order ${lead.id}: cannot contact client:`, e.message);
        }
        await sleep(3000);
    }
    leads.filter((l) => l.createdAt < startAt).forEach((l) => seen.add(l.id));
    await remindUnpaid(leads);
}

async function start() {
    if (process.env.SALES_ENABLED === "false") return log("disabled (SALES_ENABLED=false)");
    const missing = [process.env.ANTHROPIC_API_KEY ? null : "GEMINI_API_KEY", "LEADS_ENDPOINT", "LEADS_BOT_SECRET", "KASPI_PAY_LINK", "MANAGER_NUMBER"].filter((k) => k && !process.env[k]);
    if (missing.length) warn("missing settings:", missing.join(", "));
    log(`AI: ${claude.enabled() ? `Claude (${process.env.ANTHROPIC_MODEL || "claude-haiku-5-5"})${process.env.GEMINI_API_KEY ? " + Gemini backup" : ""}` : "Gemini"}`);

    setInterval(attachListener, 2000);
    await catalog.refresh(true);
    // wait until WhatsApp is connected before the first look at the sheet
    while (!sock()) await sleep(5000);
    attachListener();
    await poll();
    setInterval(() => poll().catch((e) => warn("poll error:", e.message)), POLL_MS);
    setInterval(() => sweepExpired().catch((e) => warn("sweep error:", e.message)), 5 * 60 * 1000);
}

module.exports = { start, _test: { poll, onMessages, chats, sweepExpired, isOpen, remindUnpaid } };
