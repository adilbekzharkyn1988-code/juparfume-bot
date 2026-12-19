// Catalog from the site's Merchant Center feed (prices, stock, links, short descriptions).
const { log, warn } = require("./util");

const FEED_URL = process.env.CATALOG_FEED_URL || "https://juparfume.kz/feed.xml";
const REFRESH_MS = 60 * 60 * 1000;

let products = new Map(); // slug -> { slug, title, brand, price5, price10, availability, link, desc }
let loadedAt = 0;

const decode = (s) =>
    String(s || "")
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").trim();

const tag = (item, name) => {
    const m = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return m ? decode(m[1]) : "";
};

async function refresh(force = false) {
    if (!force && products.size && Date.now() - loadedAt < REFRESH_MS) return;
    try {
        const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = await res.text();
        const next = new Map();
        for (const item of xml.match(/<item>[\s\S]*?<\/item>/g) || []) {
            const slug = tag(item, "g:item_group_id");
            const ml = parseInt(tag(item, "g:size"), 10);
            const price = parseInt(tag(item, "g:price"), 10);
            if (!slug || !ml || !price) continue;
            const p = next.get(slug) || {
                slug,
                title: tag(item, "g:title").replace(/\s+—\s+распив.*$/, ""),
                brand: tag(item, "g:brand"),
                availability: tag(item, "g:availability"),
                link: tag(item, "g:link"),
                desc: tag(item, "g:description")
                    .replace(/^.*?из оригинального флакона\.\s*/, "")
                    .replace(/\s*Оригинал, батч-код\..*$/, "")
                    .slice(0, 220),
            };
            if (ml === 5) p.price5 = price;
            if (ml === 10) p.price10 = price;
            next.set(slug, p);
        }
        if (next.size) {
            products = next;
            loadedAt = Date.now();
            log(`catalog loaded: ${products.size} fragrances`);
        }
    } catch (e) {
        warn("catalog refresh failed:", e.message);
    }
}

const availabilityRu = (a) =>
    a === "in_stock" ? "в наличии" : a === "preorder" || a === "backorder" ? "предзаказ" : "нет в наличии";

function forPrompt() {
    const all = [...products.values()];
    const out = all.filter((p) => p.availability === "out_of_stock");
    const line = (p) =>
            [
                p.slug,
                p.title,
                p.price5 ? `5 мл ${p.price5} ₸` : null,
                p.price10 ? `10 мл ${p.price10} ₸` : null,
                availabilityRu(p.availability),
                p.desc,
            ].filter(Boolean).join(" | ");
    return [
        "В НАЛИЧИИ — предлагать и добавлять в заказ можно только эти:",
        all.filter((p) => p.availability !== "out_of_stock").map(line).join("\n"),
        "",
        "НЕТ В НАЛИЧИИ — не предлагай и не добавляй в заказ. Если клиент спросит — скажи, что сейчас нет, и предложи похожий из списка «В наличии»:",
        out.length ? out.map((p) => `${p.slug} | ${p.title}`).join("\n") : "(всё в наличии)",
    ].join("\n");
}

/** Validates items chosen by the model and prices them from the catalog. */
function priceItems(items) {
    const lines = [];
    let total = 0;
    for (const it of Array.isArray(items) ? items : []) {
        const p = products.get(String(it.slug || ""));
        const ml = Number(it.ml) === 10 ? 10 : Number(it.ml) === 5 ? 5 : 0;
        const qty = Math.max(1, Math.min(10, parseInt(it.qty, 10) || 1));
        const unit = p && (ml === 5 ? p.price5 : ml === 10 ? p.price10 : 0);
        if (!p || !unit || p.availability === "out_of_stock") return null;
        lines.push({ text: `${p.title}, ${ml} мл × ${qty}`, sum: unit * qty, link: p.link });
        total += unit * qty;
    }
    return lines.length ? { lines, total } : null;
}

module.exports = { refresh, forPrompt, priceItems, size: () => products.size };
