// Bagi Rata bill reader: the app posts a photo of a restaurant bill, Claude reads the items and prices.
// The Anthropic API key lives only here (secret ANTHROPIC_API_KEY), so app users need no AI account.
import Anthropic from "@anthropic-ai/sdk";
import { handleClaim } from "./claim.js";

const MODEL = "claude-sonnet-5-5";
const MAX_IMAGE = 5 * 1024 * 1024; // base64 characters; the app sends about 300-600 KB
const ORIGINS = ["https://liuskusuma.github.io"];

const SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "Item name as printed, tidied (no codes, no qty prefix)" },
          qty: { type: "integer", description: "Number of portions on this line" },
          total: { type: "integer", description: "Line total in rupiah (qty x unit price), whole number" },
          page: { type: "integer", description: "Number of the photo this line was read from, starting at 1" },
          dup: { type: "boolean", description: "True when this is the same printed line already listed from the previous photo (the photos overlap), not a second order" }
        },
        required: ["name", "qty", "total", "page", "dup"],
        additionalProperties: false
      }
    },
    subtotal: { type: "integer", description: "Printed subtotal before tax and service, 0 if none" },
    extras: {
      type: "array",
      description: "Tax, service charge, PB1 and similar additions printed on the bill (not discounts)",
      items: {
        type: "object",
        properties: { label: { type: "string" }, amount: { type: "integer" } },
        required: ["label", "amount"],
        additionalProperties: false
      }
    },
    discount: { type: "integer", description: "Total discount printed on the bill as a positive number, 0 if none" },
    count: { type: "integer", description: "Item or portion count printed on the bill (e.g. '13 items'), 0 if none" }
  },
  required: ["items", "subtotal", "extras", "discount", "count"],
  additionalProperties: false
};

const PROMPT = `This is a photo of a restaurant or cafe bill, usually Indonesian. List every food and drink line.
- Prices are rupiah. "25.000", "25,000" and "25rb" all mean 25000. Return whole numbers.
- total is the line total (what the bill prints at the right of that line). If only a unit price is printed, multiply by qty.
- Do not list subtotal, tax, PB1, service, rounding, payment, change or discount lines as items; put tax and service in extras.
- Keep modifiers (like "Pedas" or "Less sugar") inside the item name only if they have no price of their own; a priced add-on is its own item.
- Check that the item totals add up to the printed subtotal. If they do not, look again at the digits that might be misread.
- If the photo is not a bill, return an empty items list.
- page is 1 and dup is false for every line.`;

// A long bill photographed in parts: the photos are given in order, from the top of the bill to the bottom.
const PROMPT_PAGES = n => `These ${n} photos are consecutive parts of ONE long restaurant or cafe bill, usually Indonesian, numbered photo 1 to photo ${n} from the top of the bill to the bottom. List every food and drink line of the whole bill.
- Consecutive photos usually overlap: the last lines of one photo are often the first lines of the next. List such an overlapping line from both photos, with dup false on the first and dup true on the second, so it is counted once.
- dup is true only for the same printed line seen again because the photos overlap. Two separate lines with the same name and price (ordered twice) are both dup false.
- page is the number of the photo the line was read from. Keep the lines in bill order.
- Prices are rupiah. "25.000", "25,000" and "25rb" all mean 25000. Return whole numbers.
- total is the line total (what the bill prints at the right of that line). If only a unit price is printed, multiply by qty.
- Do not list subtotal, tax, PB1, service, rounding, payment, change or discount lines as items; put tax and service in extras. Subtotal, extras, discount and count are for the whole bill and are usually printed on the last photo; list each extra once even if it shows on two photos.
- Keep modifiers (like "Pedas" or "Less sugar") inside the item name only if they have no price of their own; a priced add-on is its own item.
- Check that the item totals without dup lines add up to the printed subtotal. If they do not, look again at the digits that might be misread and at the overlap.
- If the photos are not a bill, return an empty items list.`;
const MAX_PAGES = 5;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}
const reply = (body, status, origin) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });

// Optional daily limit per visitor, if a KV namespace is bound as LIMITS (DAILY_LIMIT, default 5).
async function overLimit(env, request) {
  if (!env.LIMITS) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = `${new Date().toISOString().slice(0, 10)}:${ip}`;
  const used = +(await env.LIMITS.get(key)) || 0;
  if (used >= (+env.DAILY_LIMIT || 5)) return true;
  await env.LIMITS.put(key, String(used + 1), { expirationTtl: 172800 });
  return false;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = ORIGINS.concat((env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean));
    if (!allowed.includes(origin)) return new Response("Forbidden", { status: 403 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (new URL(request.url).pathname.startsWith("/claim")) {
      try { return await handleClaim(request, env, cors(origin)); }
      catch (e) { console.log("claim failed", e?.message); return reply({ error: "server" }, 500, origin); }
    }
    if (request.method !== "POST") return reply({ error: "method" }, 405, origin);

    // One photo ({ image, mediaType }) or the parts of one long bill ({ images: [{ image, mediaType }, ...] }).
    let body;
    try { body = await request.json(); } catch { return reply({ error: "bad_request" }, 400, origin); }
    const pages = Array.isArray(body.images) ? body.images : [{ image: body.image, mediaType: body.mediaType }];
    if (!pages.length || pages.length > MAX_PAGES) return reply({ error: "bad_image" }, 400, origin);
    for (const pg of pages) {
      if (!pg || typeof pg.image !== "string" || !pg.image || pg.image.length > MAX_IMAGE) return reply({ error: "bad_image" }, 400, origin);
      if (!["image/jpeg", "image/png", "image/webp"].includes(pg.mediaType)) pg.mediaType = "image/jpeg";
    }
    if (await overLimit(env, request)) return reply({ error: "limit" }, 429, origin);

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const msg = await client.messages.create({
        model: env.MODEL || MODEL,
        max_tokens: pages.length > 1 ? 8000 : 4000,
        output_config: { format: { type: "json_schema", schema: SCHEMA } },
        messages: [{
          role: "user",
          content: pages.length === 1
            ? [{ type: "image", source: { type: "base64", media_type: pages[0].mediaType, data: pages[0].image } }, { type: "text", text: PROMPT }]
            : pages.flatMap((pg, i) => [{ type: "text", text: `Photo ${i + 1}:` }, { type: "image", source: { type: "base64", media_type: pg.mediaType, data: pg.image } }])
              .concat({ type: "text", text: PROMPT_PAGES(pages.length) })
        }]
      });
      if (msg.stop_reason === "refusal" || msg.stop_reason === "max_tokens") return reply({ error: "unreadable" }, 422, origin);
      const text = msg.content.find(b => b.type === "text")?.text || "{}";
      return reply({ ...JSON.parse(text), pages: pages.length }, 200, origin);
    } catch (e) {
      const status = e instanceof Anthropic.APIError ? e.status : 0;
      console.log("scan failed", status, e?.message);
      return reply({ error: status === 429 || status === 529 ? "busy" : "ai_failed" }, 502, origin);
    }
  }
};
