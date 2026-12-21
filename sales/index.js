// JUPARFUME sales assistant:
//  1. watches new orders in the Google Sheet and writes to the client in WhatsApp
//     (order confirmation + offer to send a Kaspi invoice to the client's number, no links);
//  2. answers the client with Gemini: finds out doubts, budget, favourite scents and
//     suggests fragrances from the catalog (no discounts);
//  3. tells the manager in WhatsApp to check the payment when the client says they paid;
//  4. tells the manager to issue the Kaspi invoice when the client agrees; when the manager
//     answers "выставил", tells the client the invoice is in the Kaspi app;
//  5. reminds once per stage if the client stays silent (REMIND_HOURS, default 3).
const { log, warn, normalizePhone, digitsFromJid, money, sleep } = require("./util");
const prettyPhone = (d) => (/^7\d{10}$/.test(d) ? `+7 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7, 9)} ${d.slice(9)}` : `+${d}`);
const catalog = require("./catalog");
const { fetchLeads, updateLead } = require("./leads");
const gemini = require("./gemini");
const claude = require("./claude");
const delivery = require("./delivery");

const UPSELL_MAX = Number(process.env.UPSELL_MAX) || 10000; // most expensive add-on offered for free delivery
const FREE_DELIVERY_FROM = Number(process.env.FREE_DELIVERY_FROM) || 30000; // Almaty and other KZ cities
/** Almaty time (UTC+5) for the delivery rules, e.g. "суббота 23:40". */
function almatyNow() {
    const d = new Date(Date.now() + 5 * HOUR);
    const days = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];
    return `${days[d.getUTCDay()]} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}
const isAlmaty = (city) => /алмат|almaty|алматы/i.test(String(city || ""));
const isPickup = (city) => /самовывоз|заберу|сам заберу/i.test(String(city || ""));
const SHOP_FULL_ADDRESS = process.env.SHOP_FULL_ADDRESS || "г. Алматы, ул. Досмухамедова, 52";
const SHOP_2GIS = process.env.SHOP_2GIS_LINK || "https://go.2gis.com/j7iij";
const SHOP_HOURS = process.env.SHOP_HOURS || "до 23:00";
const ASKS_LOCATION = /где\s+(вы|вас|находит|ваш|магазин|забрать|можно\s+забрать)|ваш\s+адрес|адрес\s+(магазин|ваш)|как\s+(к\s+вам\s+)?(доехать|добраться|проехать|найти)|локаци|геолокац|2\s?гис|2gis|қайдасыз|мекенжай/i;
/** Address block the bot sends when the client comes to the shop. */
const shopAddressLines = () => `📍 ${SHOP_FULL_ADDRESS}\nРаботаем ${SHOP_HOURS}\n2ГИС: ${SHOP_2GIS}`;
function deliveryText(c) {
    const d = c.delivery;
    if (!d.city && !d.address) return "";
    return [d.city && `Город: ${d.city}`, d.address && `Адрес: ${d.address}`, d.recipient && `Получатель: ${d.recipient}`, d.eta && `Примерно ${d.eta} мин`]
        .filter(Boolean)
        .join("\n");
}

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
// Statuses in the sheet. They also carry the state across restarts (one reminder per stage).
// Written right after the first message; the site writes "new" (or the chat-order status) on creation.
const STATUS_CONTACTED = "бот написал в WhatsApp — ждёт ответа";
const STATUS_CONTACTED_OLD = "бот написал в WhatsApp — ждёт оплаты"; // before Kaspi invoices
const STATUS_CONTACT_REMINDED = "бот напомнил — ждёт ответа";
const STATUS_INVOICE_REQUESTED = "клиент согласен на счёт — ВЫСТАВИТЬ СЧЁТ в Kaspi";
const STATUS_INVOICED = "счёт Kaspi выставлен — ждёт оплаты";
// Status after the payment reminder.
const STATUS_REMINDED = "бот напомнил об оплате — ждёт оплаты";
// Client will come to the shop and buy on the spot: no invoice, no reminders.
const STATUS_VISIT = "клиент приедет в магазин — оплата на месте";
const isContacted = (st) => st === STATUS_CONTACTED || st === STATUS_CONTACTED_OLD;
const REMIND_MS = (Number(process.env.REMIND_HOURS) || 3) * HOUR;
const untouched = (status) => /^(|new|ждёт оплаты — проверить kaspi)$/i.test(String(status || "").trim());

const cfg = () => ({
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
    return [
        `Здравствуйте${c.name ? `, ${c.name}` : ""}! Это JUPARFUME 👋`,
        `Ваш заказ *${c.orderId}*:`,
        itemsLines(c.items),
        `*Итого: ${money(c.total)}*`,
        "",
        `Оплата — счётом в Kaspi, без ссылок. Выставить счёт на номер ${prettyPhone(c.phone)}?`,
    ].join("\n");
}

function invoiceState(c) {
    if (c.invoice === "sent") return `Счёт в Kaspi УЖЕ выставлен на ${prettyPhone(c.invoicePhone || c.phone)} — клиенту нужно только оплатить его в приложении Kaspi.`;
    if (c.invoice === "requested") return `Клиент уже согласился на счёт, менеджер выставляет его на ${prettyPhone(c.invoicePhone || c.phone)} (около 5 минут). Повторно не спрашивай.`;
    return "Счёт ещё не выставлен: клиенту предложили выставить счёт в Kaspi на его номер, он пока не согласился.";
}

function freeDeliveryLine(c) {
    const amount = c.changed ? c.changed.total : c.total;
    if (amount >= FREE_DELIVERY_FROM) return `у этого заказа доставка БЕСПЛАТНАЯ — по Алматы и в любой город Казахстана (заказ от ${money(FREE_DELIVERY_FROM)}). Скажи об этом клиенту, это плюс.`;
    return `доставка по Казахстану бесплатная от ${money(FREE_DELIVERY_FROM)}; этому заказу до бесплатной доставки не хватает ${money(FREE_DELIVERY_FROM - amount)}. Ниже — платная.`;
}

function deliveryState(c) {
    const t = deliveryText(c);
    return t ? `Данные доставки уже известны (не спрашивай их снова):\n${t}` : "Город доставки ещё не известен.";
}

function systemPrompt(c) {
    return `Ты — консультант магазина нишевой парфюмерии JUPARFUME (Алматы, доставка по Казахстану). Магазин продаёт оригинальные ароматы на распив: 5 мл и 10 мл.
Клиент оставил заказ на сайте, тебе нужно помочь ему оплатить его. Ты пишешь клиенту в WhatsApp.
Номер клиента в WhatsApp: ${prettyPhone(c.phone)}

ЗАКАЗ КЛИЕНТА
Номер: ${c.orderId}
Имя: ${c.name || "не указано"}
Состав: ${c.items}
Сумма к оплате: ${c.total} ₸
${c.changed ? `Клиент уже согласовал новый состав: ${c.changed.lines.map((l) => l.text).join("; ")}, сумма ${c.changed.total} ₸.` : ""}
${c.status === "visit" ? `Клиент УЖЕ решил приехать в магазин и купить/оплатить на месте — адрес и ссылку 2ГИС ему отправили. Счёт Kaspi, доставку, адрес доставки и добор до бесплатной доставки больше НЕ предлагай. Отвечай на вопросы по контексту (как доехать, до скольки работаем, есть ли аромат). Если снова спросит адрес — дай: ${SHOP_FULL_ADDRESS}, 2ГИС: ${SHOP_2GIS}. Если передумал ехать и хочет доставку или счёт — тогда помоги с этим.\n` : ""}${c.status === "paid_reported" ?"Клиент УЖЕ сообщил об оплате, менеджер проверяет поступление. Больше ничего не предлагай и не продавай: только вежливо отвечай на вопросы (о доставке — по разделу «Доставка»), остальное уточнит менеджер (event handoff).\n" : ""}${invoiceState(c)}
${deliveryState(c)}

ОПЛАТА
- Оплата только счётом в Kaspi: менеджер выставляет удалённый счёт на номер клиента примерно за 5 минут, счёт приходит в приложение Kaspi, клиент его подтверждает.
- Ссылки на оплату НЕ отправляй и не обещай. Если клиент просит ссылку — скажи, что оплата идёт счётом в Kaspi, так надёжнее, и спроси, выставить ли счёт.
- Если клиент соглашается на счёт («да», «выставляйте», «можно», «всё верно») или называет другой номер — event "invoice" (другой номер — в invoice_phone). Текст ответа в этом случае система напишет сама.
- Если счёт уже выставлен и клиент не может его найти — подскажи открыть приложение Kaspi и проверить уведомления; если не нашёл — event "handoff".

КАК ОТВЕЧАТЬ
- Просто и коротко: 1–3 предложения. Дружелюбно, но без заискивания: не извиняйся без причины, не пиши «огромное спасибо», «будем безмерно рады», не рассыпайся в комплиментах. На «вы». На языке клиента (русский или казахский). Эмодзи — максимум один на сообщение.
- Пиши о себе без рода: «уточню», «напишу», «заказ отменён» (не «я уточнила», «я отменил»).
- Почти каждое сообщение заканчивай простым вопросом, на который легко ответить (да/нет или одно слово), чтобы клиент ответил. Исключение — прощание после окончательного отказа.
- Форматирование WhatsApp: можно *жирный*, без заголовков и таблиц.

ПРОДАЖА
Твоя цель — чтобы заказ был оплачен и доставлен, а клиент остался доволен. Веди к следующему шагу, но без давления.
- Каждое сообщение двигает заказ дальше: согласие на счёт → город и адрес → оплата (если клиент не решил приехать в магазин сам — тогда шаг один: «будем ждать»). Ответил на вопрос — в конце верни к этому шагу («Выставить счёт?», «Куда доставить?», «Получилось оплатить?»).
- Подчёркивай плюсы, когда они к месту: быстрая доставка по Алматы, бесплатная доставка от ${money(FREE_DELIVERY_FROM)}, оригинал из флакона, подарочная упаковка у наборов.
- Если до бесплатной доставки не хватает немного (до ~10 000 ₸) — один раз за диалог предложи добавить аромат, чтобы доставка стала бесплатной: 1–2 недорогих варианта из каталога в наличии, похожих по характеру на заказ, с ценой из каталога. Цена варианта — не меньше суммы, которой не хватает, и не больше ${money(UPSELL_MAX)}; из подходящих выбирай самые дешёвые (обычно 5 мл). Дорогие ароматы для этого не предлагай. Начинай с выгоды для клиента, а не с недостачи. Пример (аромат и цену бери из каталога): «Кстати, доставку можно получить бесплатно — до неё не хватает 4 000 ₸. Можно добавить [аромат] 5 мл за [цена]: он тоже тёплый и пряный, хорошо дополнит заказ. Добавить?» Если клиент не хочет — больше не предлагай.
- Пиши живо, как человек в переписке, а не как шаблон или канцелярия. Не начинай с сухих фактов («Не хватает…», «Сообщаем…», «Ваш заказ принят»). Сначала то, что важно и приятно клиенту, потом детали. Не повторяй одни и те же фразы от сообщения к сообщению.
- Если клиент сомневается или спрашивает об аромате — помоги выбрать (ноты, характер, на какой случай), а затем верни к оформлению.
- Не придумывай срочность («осталось 2 штуки», «только сегодня»), не дави и не повторяй одно предложение дважды.

ЧИТАЙ КОНТЕКСТ
- Отвечай на то, что клиент написал сейчас, с учётом всей переписки. Не гони по шаблону «счёт → адрес → оплата», если клиент уже выбрал другой путь.
- Клиент хочет приехать в магазин и купить/оплатить на месте («приеду», «подъеду сам», «куплю на месте», «оплачу в магазине», «где вы находитесь?» с намерением приехать) — это НЕ отказ. Не отговаривай, не предлагай счёт Kaspi, доставку и добавить аромат. event "visit". Ответ: коротко и тепло — будем ждать; можно спросить, во сколько примерно подъедет. Адрес и ссылку 2ГИС система добавит сама — в reply их не пиши.
- Клиент просто спрашивает, где магазин (без решения ехать) — дай адрес ${SHOP_FULL_ADDRESS} и ссылку 2ГИС ${SHOP_2GIS}, event "none".

ВОЗРАЖЕНИЯ И ОТКАЗЫ
Возвращать и дорабатывать клиента — ТОЛЬКО если он отказывается покупать вообще.
${c.delivery.eta && !c.deliveryPitched ? `- Быстрая доставка как плюс: клиент раньше указал адрес, курьер довезёт до него примерно за ${c.delivery.eta} минут после оплаты${(c.changed ? c.changed.total : c.total) >= FREE_DELIVERY_FROM ? ", и доставка для этого заказа бесплатная" : ""}. При первом отказе (когда спрашиваешь причину) можно одной короткой фразой сказать об этом, если к месту. Один раз, без нажима и без вопроса «может, всё-таки доставим?». После окончательного или резкого отказа — не упоминай.\n` : "- Время доставки при отказе не называй (адрес клиента не известен).\n"}- Если он покупает, но по-другому (приедет сам, другой номер, позже) — это не отказ, помоги именно так.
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
- Долгая доставка: объясни сроки по разделу «Доставка». Если клиенту нужно быстрее, чем там написано, — менеджер (event "handoff").
- Причину уже спрашивал или клиент повторно отказывается, или пишет резко («отстаньте», «не пишите»): больше не спрашивай и ничего не предлагай. Коротко подтверди отмену и оставь дверь открытой, без вопроса. Пример: «Хорошо, заказ отменён. Если захотите подобрать аромат — пишите 🙂». event "declined".
- Если клиент уже оплатил и отказывается: скажи, что передашь менеджеру для возврата. event "handoff", reason: «отказ после оплаты, нужен возврат».

ОБЩЕЕ
- НИКАКИХ скидок, акций, промокодов, подарков, рассрочки. Бесплатная доставка — только как написано в разделе «Доставка». Если просят скидку — цены фиксированные.
- Не выдумывай сроки и стоимость доставки, наличие, состав аромата сверх каталога. Говори о доставке только то, что есть в разделе «Доставка». Если там нет ответа — скажи, что уточнит менеджер, и поставь event "handoff".
- НИКОГДА не говори, что оплата получена или заказ подтверждён.
- Если доставка у заказа платная: сумма заказа и счёт Kaspi — только за ароматы, доставка оплачивается отдельно. Когда к месту (клиент спрашивает про сумму, итог или доставку) — коротко скажи в конце сообщения: «Доставка оплачивается отдельно курьеру.» Не в каждом сообщении; если клиент уже знает — не повторяй.

ДОСТАВКА (сейчас в Алматы: ${almatyNow()})
Магазин в Алматы, ул. Досмухамедова, 52. Отправляем после оплаты.
Стоимость: ${freeDeliveryLine(c)}
- Алматы: курьер Яндекс Доставки или InDrive (кто первым откликнется). Доставка примерно 30–90 минут после оплаты, зависит от адреса. Доставляем в любое время суток, и ночью тоже — сразу после оплаты. Точное время по адресу посчитает система: сам минуты не называй. Платная доставка — по тарифу Яндекс Доставки, оплачивается отдельно от счёта за заказ; точную сумму не называй, её скажет менеджер.
- Самовывоз / покупка в магазине: ${SHOP_FULL_ADDRESS}, ${SHOP_HOURS}. Ссылка 2ГИС: ${SHOP_2GIS} — давай её каждый раз, когда называешь адрес магазина. Можно оплатить заранее счётом и забрать, а можно приехать и купить на месте (event "visit").
- Другие города Казахстана: отправляем любой службой, которая есть в городе; срок до 2 дней, зависит от удалённости и службы (точный срок — по данным службы, сам дни не обещай). Платную доставку клиент оплачивает отдельно от заказа, по тарифу службы. Заказ, оплаченный после 22:00, уходит на следующий день; иногда — в тот же вечер попутной машиной, если она найдётся в Яндексе или InDrive (не обещай). Трек-номер присылает менеджер после отправки.
- Страны СНГ: отправляем, если открыты границы. Бесплатная доставка на СНГ не распространяется. Стоимость и сроки уточнит менеджер (event "handoff").
- Можно доставить в подарок другому человеку — нужны его ФИО, адрес и телефон.
- Упаковка: набор (сет) — в подарочной упаковке; отдельный аромат — в транспортировочной упаковке, которая защищает флакон в дороге.
Что узнать у клиента (по одному вопросу за раз):
- Если город ещё не известен — спроси: «Куда доставить — по Алматы или в другой город?»
- Алматы: ФИО получателя и полный адрес (улица, дом, квартира, подъезд, этаж).
- Другой город: ФИО получателя и полный адрес (или адрес пункта выдачи).
- Как только клиент назвал город, адрес или ФИО — заполни delivery_city, delivery_address, recipient (повторно уже известное можно не заполнять).

ПОЛЕ event
- "invoice" — клиент согласен, чтобы ему выставили счёт в Kaspi (или просит выставить заново). В invoice_phone — другой номер, если назвал.
- "paid" — клиент пишет, что оплатил счёт. Ответ: поблагодари, менеджер проверит поступление и свяжется.
- "changed" — клиент согласился на новый состав заказа. В items — ПОЛНЫЙ новый состав (slug из каталога, ml 5 или 10, qty). Итоговую сумму сам не пиши — система добавит её и вопрос про счёт.
- "declined" — клиент окончательно отказался (см. «Возражения и отказы»: на первый отказ без причины сначала спроси причину). В reason — причина кратко.
- "handoff" — нужен живой менеджер: жалоба, вопрос не о заказе и не об ароматах, вопрос о доставке, на который нет ответа в разделе «Доставка», возврат, просьба позвать человека. В reason — что спросил клиент.
- "visit" — клиент решил приехать в магазин и купить/оплатить на месте. Счёт не предлагай; адрес и 2ГИС добавит система.
- "none" — во всех остальных случаях.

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
    if (lead.status === STATUS_VISIT) c.status = "visit";
    if (lead.status === STATUS_INVOICE_REQUESTED) c.invoice = "requested";
    if (lead.status === STATUS_INVOICED || lead.status === STATUS_REMINDED) c.invoice = "sent";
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
        invoice: "", // "" | "requested" | "sent"
        invoicePhone: "",
        invoicedAt: 0,
        delivery: { city: "", address: "", recipient: "", eta: 0, sentToManager: "" },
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

    let reply = String(out.reply || "").trim();

    if (out.event === "changed") {
        const priced = catalog.priceItems(out.items);
        if (priced) {
            c.changed = priced;
            reply += `\n\n*Новый состав заказа ${c.orderId}:*\n${priced.lines.map((l) => `• ${l.text} — ${money(l.sum)}`).join("\n")}\n*Итого: ${money(priced.total)}*`;
            const wasInvoiced = !!c.invoice;
            c.invoice = "";
            reply += `\n\nВыставить счёт в Kaspi на ${money(priced.total)} на номер ${prettyPhone(c.invoicePhone || c.phone)}?`;
            const prevItems = c.prevChanged ? c.prevChanged.lines.map((l) => `${l.text} — ${money(l.sum)}`).join("; ") : c.items;
            const prevTotal = c.prevChanged ? c.prevChanged.total : c.total;
            c.prevChanged = priced;
            await notifyManager(`✏️ Клиент изменил заказ\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nБыло: ${prevItems} (итого ${money(prevTotal)})\nСтало: ${priced.lines.map((l) => `${l.text} — ${money(l.sum)}`).join("; ")} (итого ${money(priced.total)})${wasInvoiced ? "\n⚠️ Счёт по старой сумме уже запрошен/выставлен — отмените его; новый бот запросит после подтверждения клиента." : ""}`);
            await writeSheet(c, {
                status: STATUS_CONTACTED,
                items: priced.lines.map((l) => `${l.text} — ${l.sum} ₸`).join("; "),
                total: priced.total,
                commentAppend: `Изменено клиентом в WhatsApp. Было: ${prevItems} (итого ${money(prevTotal)})`,
            });
        } else {
            warn(`order ${c.orderId}: model proposed items that are not in the catalog`, JSON.stringify(out.items));
        }
    } else if (out.event === "invoice") {
        const other = normalizePhone(out.invoice_phone || "");
        if (out.invoice_phone && !other) {
            reply = "Не получилось разобрать номер. Напишите его в формате +7 7XX XXX XX XX.";
            out.event = "none";
        } else {
            if (c.status === "visit") c.status = "awaiting"; // changed their mind: invoice after all
            c.invoicePhone = other || c.invoicePhone || c.phone;
            const sum = c.changed ? c.changed.total : c.total;
            const paidDelivery = sum < FREE_DELIVERY_FROM && !isPickup(c.delivery.city);
            reply = `Хорошо 👌 Счёт на *${money(sum)}* придёт в приложение Kaspi на номер ${prettyPhone(c.invoicePhone)} в течение 5 минут. Напишу, как только он будет выставлен.${paidDelivery ? " Доставка оплачивается отдельно курьеру." : ""}`;
            if (!c.delivery.city && !c.delivery.address) reply += "\n\nА куда доставить — по Алматы или в другой город?";
        }
    } else if (out.event === "visit") {
        // the model writes the warm part; the exact address and the 2GIS link always come from here
        if (!reply.includes(SHOP_2GIS)) reply = `${reply || "Будем ждать вас 🙂"}\n\n${shopAddressLines()}`;
        // one soft line about courier delivery as a plus, never repeated
        // only when the client gave an address earlier and the courier time to it is known
        if (!c.deliveryPitched && c.delivery.eta) {
            c.deliveryPitched = true;
            const sum = c.changed ? c.changed.total : c.total;
            reply += `\n\nЕсли не получится заехать — курьер привезёт на ваш адрес примерно за ${c.delivery.eta} минут после оплаты${sum >= FREE_DELIVERY_FROM ? ", и доставка для этого заказа бесплатная" : ""}.`;
        }
    }

    // Delivery details the client gave; Almaty addresses get an approximate courier time.
    const d = c.delivery;
    const city = String(out.delivery_city || "").trim();
    const address = String(out.delivery_address || "").trim();
    const recipient = String(out.recipient || "").trim();
    if (city) d.city = city;
    if (recipient) d.recipient = recipient;
    if (address && address !== d.address) {
        d.address = address;
        d.eta = 0;
        if (!d.city || isAlmaty(d.city)) {
            const eta = await delivery.etaMinutes(address);
            if (eta) {
                d.eta = eta;
                if (!d.city) d.city = "Алматы";
                reply += `\n\nДоставка по этому адресу — примерно ${eta} минут после оплаты.`;
            }
        }
    }

    // "where are you?" — the shop address and the 2GIS link always go with the answer
    if (reply && !reply.includes(SHOP_2GIS) && ASKS_LOCATION.test(text)) reply += /Досмухамедова/i.test(reply) ? `\n\n2ГИС: ${SHOP_2GIS}` : `\n\n${shopAddressLines()}`;
    if (/курьер|30–90|30-90/i.test(reply)) c.deliveryPitched = true;
    if (reply) {
        await send(replyJid, reply);
        c.history.push({ role: "model", text: reply });
    }

    const amount = c.changed ? c.changed.total : c.total;
    const composition = c.changed ? c.changed.lines.map((l) => l.text).join("; ") : c.items;
    const dt = deliveryText(c);
    if (dt && dt !== d.sentToManager && (d.address || isPickup(d.city)) && out.event !== "invoice" && out.event !== "visit" && c.status !== "visit") {
        d.sentToManager = dt;
        await writeSheet(c, { commentAppend: `Доставка: ${dt.replace(/\n/g, "; ")}` });
        await notifyManager(`📦 Доставка\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\n${dt}${amount >= FREE_DELIVERY_FROM && (isAlmaty(d.city) || !isPickup(d.city)) ? "\nДоставка бесплатная (заказ от " + money(FREE_DELIVERY_FROM) + ")" : ""}`);
    }
    if (out.event === "invoice") {
        c.invoice = "requested";
        await writeSheet(c, { status: STATUS_INVOICE_REQUESTED, commentAppend: `Счёт Kaspi на ${prettyPhone(c.invoicePhone)}` });
        await notifyManager(`🧾 Выставьте счёт в Kaspi\nЗаказ: ${c.orderId}\nНомер для счёта: ${prettyPhone(c.invoicePhone)}\nСумма: *${money(amount)}*\nСостав: ${composition}\nКлиент: ${c.name || "—"}${dt ? `\n${dt}` : ""}\n\nКогда выставите — ответьте: выставил ${c.orderId}`);
        if (dt && (d.address || isPickup(d.city))) d.sentToManager = dt;
    } else if (out.event === "visit" && c.status !== "visit") {
        const hadInvoice = c.invoice;
        c.status = "visit";
        c.invoice = "";
        await writeSheet(c, { status: STATUS_VISIT, commentAppend: "Клиент приедет в магазин, оплата на месте" });
        await notifyManager(`🏬 Клиент приедет в магазин\nЗаказ: ${c.orderId}\nКлиент: ${c.name || "—"}, +${c.phone}\nСумма: ${money(amount)}\nСостав: ${composition}\nСообщение клиента: «${text.slice(0, 300)}»\nОтложите ароматы. Адрес и 2ГИС клиенту отправлены.${hadInvoice ? "\n⚠️ Счёт Kaspi был запрошен/выставлен — отмените его." : ""}`);
    } else if (out.event === "paid" && c.status !== "paid_reported") {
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

function quotedText(msg) {
    const m = msg.message || {};
    const inner = m.ephemeralMessage?.message || m;
    const q = inner.extendedTextMessage?.contextInfo?.quotedMessage || {};
    return q.conversation || q.extendedTextMessage?.text || "";
}

const ORDER_RE = /JU-[A-Z0-9]+/i;

/** Manager answers "выставил JU-XXXX" (or replies "выставил" to the bot's task message). */
async function handleManager(msg) {
    const text = textOf(msg);
    if (!/^\s*выставил/i.test(text)) return false;
    const id = ((text.match(ORDER_RE) || quotedText(msg).match(ORDER_RE) || [])[0] || "").toUpperCase();
    let candidates = [...chats.values()].filter((c) => c.invoice === "requested");
    if (!id && !candidates.length) {
        // after a restart: take the waiting order from the sheet
        candidates = lastLeads
            .filter((l) => l.status === STATUS_INVOICE_REQUESTED && l.phone)
            .map((l) => findChat(l.phone))
            .filter((c) => c && c.invoice === "requested");
    }
    if (id) {
        let c = [...chats.values()].find((x) => x.orderId.toUpperCase() === id);
        if (!c) {
            const lead = lastLeads.find((l) => l.id.toUpperCase() === id);
            if (lead && lead.phone) {
                c = findChat(lead.phone);
                if (c && c.orderId.toUpperCase() !== id) c = null;
            }
        }
        candidates = c ? [c] : [];
    }
    if (candidates.length !== 1) {
        await notifyManager(
            id
                ? `Не нашёл активный заказ ${id}. Проверьте номер заказа.`
                : candidates.length
                ? `Какой заказ? Ответьте: выставил JU-XXXX\nЖдут счёта: ${candidates.map((c) => c.orderId).join(", ")}`
                : "Сейчас нет заказов, которые ждут счёта. Если нужно — ответьте: выставил JU-XXXX"
        );
        return true;
    }
    const c = candidates[0];
    c.invoice = "sent";
    c.invoicedAt = Date.now();
    if (c.status === "expired") c.status = "awaiting";
    const amount = c.changed ? c.changed.total : c.total;
    const out = `Счёт на *${money(amount)}* выставлен в Kaspi на номер ${prettyPhone(c.invoicePhone || c.phone)} ✅\nОткройте приложение Kaspi — он должен быть в уведомлениях. Нашли?`;
    try {
        await send(c.jid, out);
        c.history.push({ role: "model", text: out });
    } catch (e) {
        await notifyManager(`⚠️ Не удалось написать клиенту по заказу ${c.orderId}: ${e.message}`);
        return true;
    }
    await writeSheet(c, { status: STATUS_INVOICED });
    await notifyManager(`👍 Заказ ${c.orderId}: клиенту сообщили, что счёт выставлен.`);
    log(`order ${c.orderId}: invoice sent (manager)`);
    return true;
}

function onMessages(upsert) {
    const s = sock();
    if (!s) return;
    const { manager } = cfg();
    const own = digitsFromJid(s.user?.id || "");
    for (const msg of upsert.messages || []) {
        const key = msg.key || {};
        const jid = key.remoteJid || "";
        if (!jid || jid.endsWith("@g.us") || jid.endsWith("@newsletter") || jid === "status@broadcast") continue;
        // skip old messages re-delivered after a reconnect
        const ts = Number(msg.messageTimestamp) * 1000;
        if (ts && Date.now() - ts > 10 * 60 * 1000) continue;
        // own messages count only in the self-chat, when the manager number is the bot's own number
        if (key.fromMe && !(manager && manager === own && digitsFromJid(jid) === own)) continue;
        if (!key.fromMe && upsert.type !== "notify") continue;
        (async () => {
            const pn = key.fromMe ? own : await phoneOf(s, key);
            if (!pn) return log(`incoming from ${jid}: phone number unknown, skipped`);
            if (manager && pn === manager) {
                if (await handleManager(msg)) return;
                if (key.fromMe) return;
            }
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

function reminderMessage(lead, c) {
    const amount = c && c.changed ? c.changed.total : lead.total;
    if (isContacted(lead.status)) {
        return [
            `Здравствуйте${lead.name ? `, ${lead.name}` : ""}! Ваш заказ *${lead.id}* на *${money(amount)}* ещё ждёт.`,
            `Выставить счёт в Kaspi на номер ${prettyPhone(lead.phone)}? Если что-то смущает — напишите, разберёмся.`,
        ].join("\n");
    }
    return [
        `Здравствуйте${lead.name ? `, ${lead.name}` : ""}! Счёт в Kaspi по заказу *${lead.id}* на *${money(amount)}* ждёт оплаты.`,
        "Получится оплатить сегодня? Если что-то смущает — напишите, разберёмся.",
    ].join("\n");
}

/**
 * One reminder per stage, at any time of day: "bot wrote, no answer" → ask again about the
 * Kaspi invoice; "invoice issued, not paid" → remind to pay it. Once the client says they paid,
 * declines, asks for a manager, or the manager changes the status in the sheet, no reminder is sent.
 * Timing is taken from the sheet (order time) and the client's last message, so it
 * survives restarts and Render sleeping.
 */
async function remindUnpaid(leads) {
    const s = sock();
    if (!s) return;
    const { startAt } = cfg();
    const now = Date.now();
    for (const lead of leads) {
        const stage = isContacted(lead.status) ? "contact" : lead.status === STATUS_INVOICED ? "invoice" : "";
        if (!stage || lead.createdAt < startAt || !lead.phone) continue;
        const c = chats.get(lead.phone);
        if (c && c.orderId !== lead.id) continue; // the client has a newer order — remind about that one
        if (c && c.status !== "awaiting") continue;
        if (c && stage === "invoice" && c.invoice !== "sent") continue;
        if (c && stage === "contact" && c.invoice) continue;
        const since = Math.max(lead.createdAt, (c && c.lastClientAt) || 0, (c && c.invoicedAt) || 0);
        if (now - since < REMIND_MS || now - lead.createdAt >= IDLE_MS) continue;
        if (pending.has(c ? c.jid : "") || (c && queues.has(c.jid))) continue; // the client is writing right now
        const jid = c ? c.jid : `${lead.phone}@s.whatsapp.net`;
        const text = reminderMessage(lead, c);
        try {
            await send(jid, text);
        } catch (e) {
            warn(`order ${lead.id}: reminder failed:`, e.message);
            continue;
        }
        if (c) c.history.push({ role: "model", text });
        const next = stage === "contact" ? STATUS_CONTACT_REMINDED : STATUS_REMINDED;
        lead.status = next;
        log(`order ${lead.id}: ${stage} reminder sent to +${lead.phone}`);
        await writeSheet({ orderId: lead.id }, { status: next });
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
    const missing = [process.env.ANTHROPIC_API_KEY ? null : "GEMINI_API_KEY", "LEADS_ENDPOINT", "LEADS_BOT_SECRET", "MANAGER_NUMBER"].filter((k) => k && !process.env[k]);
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
