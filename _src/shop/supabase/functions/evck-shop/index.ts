// evck-shop — checkout service of the EVChargeking webshop (Supabase project "Belinus Portal").
//
//   POST /quote            { country, buyer, vat, deliv, items:[{pid,sel,qty}] }      -> lines and totals (server prices)
//   POST /vat-check        { country, vat }                                           -> { valid: true|false|null } (EU VIES)
//   POST /order            quote fields + { customer, pay, lang, terms, remind }      -> { number, token, checkoutUrl }
//   GET  /status?o=TOKEN                                                              -> order status for the confirmation page
//   POST /simulate         { token, result }                                          -> test payments when no Mollie key is set
//   POST /mollie-webhook   (called by Mollie)                                         -> updates the order from Mollie
//   POST /reminders/run    (scheduled, header x-cron-key)                             -> reminders for unfinished orders + 30-day clean-up
//   GET  /unsubscribe?o=TOKEN                                                         -> no reminder for this order
//
// Prices never come from the browser: every order is priced here from the published catalogue.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   MOLLIE_API_KEY    Mollie key. Without it the service runs its own payment simulator.
//                     A live key ("live_...") is REFUSED unless EVCK_ALLOW_LIVE=1, so the preview can never take real money.
//   EVCK_ALLOW_LIVE   set to 1 only at go-live.
//   EVCK_LIVE_TEST    1 = real payments, Odoo order kept as quotation marked LIVE TEST (for a one-off live check).
//   ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY   Odoo API user (evck.odoo.com). Paid orders go to Odoo (see odooOrder).
//   EVCK_CRON_KEY     key for /reminders/run, /docs/sync, /mail-preview, /mail-test (or the database scheduler key).  EVCK_MAILGUN_KEY + EVCK_MAILGUN_DOMAIN  e-mail (see sendMail).
//   POST /odoo-preview {token}  what would be created in Odoo (writes nothing) · POST /odoo-retry {token}  retry a failed hand-over
// E-mail + PDF documents: see "customer e-mails" below. Not done yet: portal account (TODO in onPaid()).
// Deploy with verify_jwt = false (public endpoint; it does its own validation).
import { createClient } from "npm:@supabase/supabase-js@2";

// The catalogue (products, VAT rates, delivery prices, promotion) is published with the site as /assets/shop-catalog.json
// by _src/app/build.py, so the pages and this service always use the same figures. Cached for five minutes.
type Cat = { products: Record<string, { p: number; n: string; w: number; a: { l: string; x: number }[][] }>; baseVat: number; vat: Record<string, number>; eu: string[]; ship: Record<string, { home: number | null; pickup: number | null }>; freeShip: { countries: string[]; over: number }; promo: { pid: number; pct: number; until: string } };
const CATALOG_URL = Deno.env.get("EVCK_CATALOG_URL") || "https://evchargeking-website.b-cdn.net/assets/shop-catalog.json";
let CAT: Cat | null = null, catAt = 0;
async function cat(): Promise<Cat> {
  if (CAT && Date.now() - catAt < 300000) return CAT;
  const r = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(8000) }); if (!r.ok) { if (CAT) return CAT; throw new Error("catalogue " + r.status); }
  CAT = await r.json(); catAt = Date.now(); return CAT!;
}
const vatFormat = (country: string, vat: string) => new RegExp("^" + (country === "GR" ? "EL" : country) + "[0-9A-Z+*]{2,13}$").test(vat);

const ORIGINS = ["https://evchargeking-website.b-cdn.net", "https://evchargeking.com", "https://www.evchargeking.com", "http://127.0.0.1:8766", "http://localhost:8766"];
const LANGS = ["nl", "fr", "en", "es", "de", "it", "pt"];
const MOLLIE = Deno.env.get("MOLLIE_API_KEY") || "";
const ALLOW_LIVE = Deno.env.get("EVCK_ALLOW_LIVE") === "1";
// EVCK_LIVE_TEST=1: real payments, but the Odoo order stays a quotation "LIVE TEST – niet leveren" (no manufacturing, no delivery)
const LIVE_TEST = Deno.env.get("EVCK_LIVE_TEST") === "1";
const FN_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/evck-shop`;
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// ---- Odoo (evck.odoo.com) over JSON-RPC. Secrets: ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY.
const ODOO = { url: (Deno.env.get("ODOO_URL") || "").replace(/\/+$/, ""), db: Deno.env.get("ODOO_DB") || "", user: Deno.env.get("ODOO_USER") || "", key: Deno.env.get("ODOO_API_KEY") || "" };
let odooUid: number | null = null;
async function odooRpc(service: string, method: string, args: unknown[]) {
  const r = await fetch(ODOO.url + "/jsonrpc", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", id: Date.now(), params: { service, method, args } }) });
  const j = await r.json();
  if (j.error) throw new Error("odoo: " + (j.error.data?.message || j.error.message));
  return j.result;
}
async function odooUidGet() { if (odooUid) return odooUid; odooUid = await odooRpc("common", "authenticate", [ODOO.db, ODOO.user, ODOO.key, {}]) || null; return odooUid; }
async function odoo(model: string, method: string, args: unknown[], kw: Record<string, unknown> = {}) {
  const uid = await odooUidGet(); if (!uid) throw new Error("odoo: login refused");
  return odooRpc("object", "execute_kw", [ODOO.db, uid, ODOO.key, model, method, args, kw]);
}
const cors = (req: Request) => {
  const o = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Vary": "Origin", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
};
const json = (req: Request, o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors(req), "content-type": "application/json", "cache-control": "no-store" } });
class Bad extends Error { code: string; constructor(code: string, msg?: string) { super(msg || code); this.code = code; } }
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);

// ---------- pricing (same rules as the pages) ----------
function gross(C: Cat, pid: number, sel: number[]) {
  const PROMO = C.promo, promoOn = pid === PROMO.pid && new Date() <= new Date(PROMO.until + "T23:59:59+01:00");
  const p = C.products[pid]; if (!p) throw new Bad("unknown_product");
  let g = p.p; const opts: string[] = [];
  p.a.forEach((vals, i) => { const v = vals[Number(sel?.[i] ?? 0)]; if (!v) throw new Bad("unknown_option"); g += v.x || 0; opts.push(v.l); });
  const full = g; if (promoOn) g = Math.round(g * (100 - PROMO.pct)) / 100;
  return { gross: g, full, opts };
}
type Item = { pid: number; sel: number[]; qty: number };
async function viesValid(country: string, vat: string): Promise<boolean | null> {
  const cc = country === "GR" ? "EL" : country, num = vat.replace(/^[A-Z]{2}/, "");
  try {
    const r = await fetch(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${cc}/vat/${encodeURIComponent(num)}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null; const j = await r.json();
    if (typeof j.isValid === "boolean" && (j.userError === "VALID" || j.userError === "INVALID" || !j.userError)) return j.isValid;
    return null;                                   // member state service unavailable, etc.
  } catch { return null; }
}
async function quote(b: any, opts: { checkVat?: boolean } = {}) {
  const C = await cat(), SHIP = C.ship, VAT = C.vat, EU = new Set(C.eu), BASE_VAT = C.baseVat, FREE = new Set(C.freeShip.countries);
  const country = str(b.country, 2).toUpperCase(); if (!SHIP[country]) throw new Bad("country");
  const buyer = b.buyer === "company" ? "company" : "private";
  const items: Item[] = (Array.isArray(b.items) ? b.items : []).slice(0, 40).map((i: any) => ({ pid: Number(i.pid), sel: (Array.isArray(i.sel) ? i.sel : []).map(Number), qty: Math.max(1, Math.min(50, Math.floor(Number(i.qty) || 1))) }));
  if (!items.length) throw new Bad("empty");
  const vat = str(b.vat, 20).replace(/[\s.\-]/g, "").toUpperCase();
  let vatState: "none" | "format" | "valid" | "invalid" | "unverified" = "none";
  if (buyer === "company" && vat) {
    if (!vatFormat(country, vat)) vatState = "invalid";
    else if (!opts.checkVat) vatState = "format";
    else { const v = await viesValid(country, vat); vatState = v === true ? "valid" : v === false ? "invalid" : "unverified"; }
  }
  // 0% only outside the EU (export) or for an EU company outside Belgium whose VAT number VIES confirmed
  const reverse = buyer === "company" && country !== "BE" && EU.has(country) && (vatState === "valid" || (!opts.checkVat && vatState === "format"));
  const rate = !EU.has(country) ? 0 : reverse ? 0 : VAT[country];
  const lines = items.map((it) => { const g = gross(C, it.pid, it.sel); const ex = g.gross / BASE_VAT; return { pid: it.pid, name: C.products[it.pid].n, options: g.opts, qty: it.qty, unitEx: ex, lineEx: ex * it.qty, promo: g.full !== g.gross }; });
  const sub = lines.reduce((a, l) => a + l.lineEx, 0);
  const rates = SHIP[country]; let deliv = b.deliv === "pickup" ? "pickup" : "home"; if (rates[deliv as "home" | "pickup"] == null) deliv = rates.home != null ? "home" : "pickup";
  let ship = rates[deliv as "home" | "pickup"] ?? 0;
  const goods = sub * (1 + (EU.has(country) ? VAT[country] : 0) / 100);
  const free = FREE.has(country) && goods >= C.freeShip.over - 0.005; if (free) ship = 0;
  const ex = sub + ship, vatAmt = ex * rate / 100;
  return { country, buyer, vat, vatState, reverse, eu: EU.has(country), deliv, rate, lines: lines.map((l) => ({ ...l, unitEx: r2(l.unitEx), lineEx: r2(l.lineEx) })), sub: r2(sub), ship: r2(ship), free, vatAmount: r2(vatAmt), total: r2(ex + vatAmt), currency: "EUR" };
}

// ---------- orders ----------
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
function orderNumber() { const d = new Date().toISOString().slice(2, 10).replace(/-/g, ""); return `EVT${d}-${String(Math.floor(1000 + Math.random() * 9000))}`; }
const PAYMAP: Record<string, string> = { card: "creditcard", googlepay: "creditcard", kbc: "kbc", bancontact: "bancontact", ideal: "ideal", paypal: "paypal", applepay: "applepay", klarna: "klarna", transfer: "banktransfer", eps: "eps", twint: "twint", blik: "blik", p24: "przelewy24", trustly: "trustly", satispay: "satispay", mobilepay: "mobilepay" };
const MLOCALE: Record<string, string> = { nl: "nl_BE", fr: "fr_BE", en: "en_GB", es: "es_ES", de: "de_DE", it: "it_IT", pt: "pt_PT" };

async function mollie(path: string, init: RequestInit = {}) {
  const r = await fetch("https://api.mollie.com/v2" + path, { ...init, headers: { authorization: `Bearer ${MOLLIE}`, "content-type": "application/json", ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({})); return { ok: r.ok, status: r.status, j };
}
async function addEvent(id: string, ev: Record<string, unknown>) {
  const { data } = await db.from("evck_orders").select("events").eq("id", id).single();
  await db.from("evck_orders").update({ events: [...((data?.events as unknown[]) || []), { at: new Date().toISOString(), ...ev }] }).eq("id", id);
}
async function setStatus(o: any, status: string, extra: Record<string, unknown> = {}) {
  if (o.status === status) return;
  if (o.status === "paid") return;                    // a paid order never goes back
  await db.from("evck_orders").update({ status, ...(status === "paid" ? { paid_at: new Date().toISOString() } : {}), ...extra }).eq("id", o.id);
  await addEvent(o.id, { status });
  if (status === "paid") await onPaid(o);
}
async function onPaid(o: any) {
  // Odoo first; a failure here never undoes the payment: it is logged on the order and can be retried with /odoo-retry.
  try { const { data: fresh } = await db.from("evck_orders").select("*").eq("id", o.id).single(); await odooOrder(fresh || o); } catch (e) { console.error(e); await addEvent(o.id, { odoo_error: String((e as Error).message).slice(0, 300) }); }
  // confirmation e-mail (Mailgun); never blocks the order
  try { const { data: fresh } = await db.from("evck_orders").select("*").eq("id", o.id).single(); await sendConfirm(fresh || o); } catch (e) { console.error(e); }
  // TODO: customer account in the service portal.
}

// ---------- paid order -> Odoo (evck.odoo.com, company EVChargeking) ----------
// Test orders (Mollie test key or simulator) stay QUOTATIONS marked "TEST – niet leveren": no manufacturing, no label, no stock move.
// Live orders are confirmed (action_confirm), which starts the normal flow: manufacturing order, delivery, Sendcloud label.
const CARRIER = { home: 4, pickup: 6 };     // delivery.carrier: 4 "DPD Shipping", 6 "DPD Pickup Point"
const TEAM_WEBSITE = 2;
const OLANG: Record<string, string> = { nl: "nl_NL", fr: "fr_FR", en: "en_US" };
const EN = { context: { lang: "en_US" } };
const norm = (x: unknown) => String(x ?? "").trim().toLowerCase().replace(/\s+/g, " ");
let ODOO_CACHE: { countries?: Record<string, number> } = {};
// languages active in the EVChargeking Odoo: en_US, fr_FR, nl_NL (the other site languages use English documents)
const oLang = async (l: string) => OLANG[l] || "en_US";
async function oCountry(code: string) {
  if (!ODOO_CACHE.countries) ODOO_CACHE.countries = Object.fromEntries((await odoo("res.country", "search_read", [[]], { fields: ["code"] })).map((r: any) => [r.code, r.id]));
  const id = ODOO_CACHE.countries[code]; if (!id) throw new Error("odoo: unknown country " + code); return id;
}
// catalogue product = Odoo product.template id; the chosen options are its attributes (variant or no-variant)
async function oProduct(tmpl: number, options: string[]) {
  const C = await cat(), p = C.products[tmpl];
  const ptav = await odoo("product.template.attribute.value", "search_read", [[["product_tmpl_id", "=", tmpl]]], { fields: ["name", "attribute_id", "ptav_active"], ...EN });
  const attrIds = [...new Set(ptav.map((v: any) => v.attribute_id[0]))];
  const attrs = attrIds.length ? await odoo("product.attribute", "read", [attrIds], { fields: ["name", "create_variant"], ...EN }) : [];
  const byId = Object.fromEntries(attrs.map((a: any) => [a.id, a]));
  const variant: number[] = [], noVariant: number[] = [];
  // options come in the catalogue's attribute order; the attribute names are in the source data, the values in the catalogue
  const src = (p?.a || []).map((vals, i) => ({ i, labels: vals.map((v) => v.l) }));
  options.forEach((label, i) => {
    const hits = ptav.filter((v: any) => v.ptav_active !== false && norm(v.name) === norm(label) && src[i]?.labels.some((l) => norm(l) === norm(label)));
    // when the same value name exists for two attributes, keep the attribute that holds all of this option's alternatives
    const pick = hits.length <= 1 ? hits[0] : hits.find((h: any) => src[i].labels.every((l) => ptav.some((v: any) => v.attribute_id[0] === h.attribute_id[0] && norm(v.name) === norm(l))));
    if (!pick) throw new Error(`odoo: option "${label}" not found on product ${tmpl}`);
    (byId[pick.attribute_id[0]]?.create_variant === "no_variant" ? noVariant : variant).push(pick.id);
  });
  const dom: unknown[] = [["product_tmpl_id", "=", tmpl]]; for (const id of variant) dom.push(["product_template_attribute_value_ids", "=", id]);
  const prods = await odoo("product.product", "search_read", [dom], { fields: ["display_name", "product_template_attribute_value_ids"], limit: 5, ...EN });
  const prod = prods.find((x: any) => x.product_template_attribute_value_ids.filter((id: number) => !noVariant.includes(id)).length === variant.length) || (variant.length === 0 ? prods[0] : null);
  if (!prod) throw new Error(`odoo: no variant of product ${tmpl} for ${options.join(" / ")}`);
  return { product_id: prod.id, display: prod.display_name, noVariant };
}
async function odooPlan(o: any) {
  const q = o.totals || {}, c = o.customer || {}, test = !!o.test, company = q.buyer === "company";
  const country = await oCountry(o.country), lang = await oLang(o.lang);
  const person = `${c.first} ${c.last}`.trim();
  const lines = [];
  for (const l of o.items || []) { const pr = await oProduct(Number(l.pid), l.options || []); lines.push({ ...pr, qty: l.qty, price_unit: l.unitEx, name_hint: l.name }); }
  const deliv = q.deliv === "pickup" ? "pickup" : "home";
  const [carrier] = await odoo("delivery.carrier", "read", [[CARRIER[deliv]]], { fields: ["name", "product_id"], ...EN });
  const pt = q.point;
  const ship = deliv === "pickup" && pt
    ? { name: person, street: `${pt.street} ${pt.house_number}`.trim(), zip: pt.postal_code, city: pt.city }
    : { name: person, street: c.street, zip: c.zip, city: c.city };
  const liveTest = !test && LIVE_TEST;
  return {
    test, liveTest, ref: `${test ? "TEST – niet leveren · " : liveTest ? "LIVE TEST – niet leveren · " : ""}${o.number}`, lang, country,
    partner: { name: company ? c.company : person, is_company: company, vat: company && q.vat ? q.vat : false, email: o.email, phone: c.phone || false, street: c.street, zip: c.zip, city: c.city, country_id: country, lang },
    contact: company ? { name: person, type: "contact", email: o.email, phone: c.phone || false, lang } : null,
    shipping: { ...ship, type: "delivery", email: o.email, phone: c.phone || false, country_id: country, lang },
    carrier: { id: CARRIER[deliv], name: carrier.name, product_id: carrier.product_id[0], price_unit: q.ship || 0 },
    lines, point: deliv === "pickup" && pt ? odooPoint(pt) : null,
    payment: { provider: o.provider, mollie_id: o.mollie_id || null, method: o.pay_method || null, amount: Number(o.amount) },
  };
}
// the same shape as the pickup points that the Odoo Sendcloud module stores today (sale.order.access_point_address)
function odooPoint(p: any) {
  const addr = `${p.street} ${p.house_number}`.trim();
  return { ...p, address: `${addr}, ${p.city} (${p.postal_code})`, is_active: true, carrier_name: String(p.carrier || "").toUpperCase(), operating_carrier_code: p.carrier, operating_carrier_name: String(p.carrier || "").toUpperCase(),
    extra_data: { shop_type: p.shop_type }, pick_up_point_name: p.name, pick_up_point_address: addr, pick_up_point_town: p.city, pick_up_point_postal_code: p.postal_code, pick_up_point_country: p.country, pick_up_point_state: null };
}
async function odooOrder(o: any) {
  if (!ODOO.key) { await addEvent(o.id, { note: "Odoo not configured" }); return null; }
  const { data: cur } = await db.from("evck_orders").select("odoo_id").eq("id", o.id).single();
  if (cur?.odoo_id) return cur.odoo_id;                                  // never twice
  const P = await odooPlan(o);
  // customer: re-use the contact with this e-mail, else create it
  const found = await odoo("res.partner", "search_read", [[["email", "=ilike", o.email], ["parent_id", "=", false], ["type", "=", "contact"]]], { fields: ["id", "street", "zip", "city", "country_id", "vat", "lang"], limit: 1, order: "id desc" });
  let partner: number, invoice: number;
  if (found.length) {
    partner = found[0].id;
    // the customer's documents follow the language of the site they just ordered on
    if (found[0].lang !== P.lang) await odoo("res.partner", "write", [[partner], { lang: P.lang }]);
    const same = norm(found[0].street) === norm(P.partner.street) && norm(found[0].zip) === norm(P.partner.zip) && found[0].country_id?.[0] === P.country && (!P.partner.vat || norm(found[0].vat) === norm(P.partner.vat));
    invoice = same ? partner : await odoo("res.partner", "create", [{ ...P.partner, type: "invoice", parent_id: partner, is_company: false, name: P.partner.name }]);
  } else { partner = await odoo("res.partner", "create", [P.partner]); invoice = partner; }
  if (P.contact && !found.length) await odoo("res.partner", "create", [{ ...P.contact, parent_id: partner }]);
  const shipping = await odoo("res.partner", "create", [{ ...P.shipping, parent_id: partner }]);
  const vals: Record<string, unknown> = {
    partner_id: partner, partner_invoice_id: invoice, partner_shipping_id: shipping, team_id: TEAM_WEBSITE, client_order_ref: P.ref,
    carrier_id: P.carrier.id, payment_term_id: 1,
    order_line: [
      ...P.lines.map((l) => [0, 0, { product_id: l.product_id, product_uom_qty: l.qty, price_unit: l.price_unit, discount: 0, ...(l.noVariant.length ? { product_no_variant_attribute_value_ids: [[6, 0, l.noVariant]] } : {}) }]),
      [0, 0, { product_id: P.carrier.product_id, name: P.carrier.name, product_uom_qty: 1, price_unit: P.carrier.price_unit, discount: 0, is_delivery: true }],
    ],
  };
  if (P.point) vals.access_point_address = P.point;
  // the order carries exactly what the customer paid on the webshop: explicit prices and discount 0, so a price list on the customer
  // in Odoo (e.g. "Installateur", -24%) is not applied on top of the webshop price
  const so = await odoo("sale.order", "create", [vals], { context: { lang: P.lang } });
  await db.from("evck_orders").update({ odoo_id: so }).eq("id", o.id);
  const [rec] = await odoo("sale.order", "read", [[so]], { fields: ["name", "amount_total"] });
  if (rec?.name) await db.from("evck_orders").update({ odoo_name: rec.name }).eq("id", o.id);
  const pay = P.payment.mollie_id ? `Mollie ${P.payment.mollie_id}${P.payment.method ? " (" + P.payment.method + ")" : ""}` : `${P.payment.provider}`;
  await odoo("sale.order", "message_post", [[so]], { body: `Webshop ${o.number} – betaald via ${pay}: € ${P.payment.amount.toFixed(2)}${P.test ? ". TESTBESTELLING – niet leveren, mag verwijderd worden." : P.liveTest ? ". LIVE TEST – echte betaling, niet leveren; terugbetalen in Mollie en daarna verwijderen." : "."}`, message_type: "comment", subtype_xmlid: "mail.mt_note" });
  const confirm = !P.test && !P.liveTest;
  if (confirm) await odoo("sale.order", "action_confirm", [[so]]);
  // real money: record the Mollie payment on the order, as the old Odoo webshop did (payment.transaction, state done)
  let tx: number | null = null;
  if (!P.test && P.payment.mollie_id) {
    try { tx = await odooPaidTx(o, so, partner, P, !confirm); }
    catch (e) { await addEvent(o.id, { odoo_tx_error: String((e as Error).message).slice(0, 300) }); }
  }
  await addEvent(o.id, { odoo: rec?.name, odoo_total: rec?.amount_total, confirmed: confirm, odoo_tx: tx });
  if (rec && Math.abs(Number(rec.amount_total) - P.payment.amount) > 0.02) await addEvent(o.id, { odoo_warning: `Odoo total ${rec.amount_total} differs from paid ${P.payment.amount}` });
  return so;
}

// Mollie method -> Odoo payment.method code
const OMETHOD: Record<string, string> = { creditcard: "card", bancontact: "bancontact", ideal: "ideal", paypal: "paypal", applepay: "apple_pay", googlepay: "google_pay", klarna: "klarna", klarnapaylater: "klarna", klarnasliceit: "klarna", banktransfer: "bank_transfer", kbc: "kbc_cbc", belfius: "belfius", eps: "eps", przelewy24: "p24", twint: "twint", trustly: "trustly", satispay: "satispay", mobilepay: "mobile_pay", blik: "blik" };
// A payment.transaction in state "done" on the Odoo Mollie provider, linked to the order, plus the payment on the Mollie journal
// (see odooBookPayment): the order shows as paid, exactly like the old webshop, without Odoo's own "Payment Done" e-mail.
// skipPost = true (live test): the transaction is shown on the quotation, but Odoo books nothing and confirms nothing.
async function odooPaidTx(o: any, so: number, partner: number, P: any, skipPost: boolean) {
  // Odoo lets only "Administration: Settings" users read payment.provider; the provider id is also on every earlier Mollie transaction
  let prov: any = null;
  try { [prov] = await odoo("payment.provider", "search_read", [[["code", "=", "mollie"], ["company_id", "=", 1]]], { fields: ["id", "state", "payment_method_ids"], limit: 1 }); }
  catch { const [t] = await odoo("payment.transaction", "search_read", [[["provider_code", "=", "mollie"], ["company_id", "=", 1]]], { fields: ["provider_id"], order: "id desc", limit: 1 }); if (t?.provider_id) prov = { id: t.provider_id[0], payment_method_ids: [] }; }
  if (!prov) throw new Error("odoo: no Mollie payment provider");
  const code = OMETHOD[String(P.payment.method || "")] || "card";
  let [pm] = await odoo("payment.method", "search_read", [[["code", "=", code]]], { fields: ["id"], limit: 1, context: { active_test: false } });
  if (!pm && prov.payment_method_ids?.length) pm = { id: prov.payment_method_ids[0] };
  if (!pm) [pm] = await odoo("payment.method", "search_read", [[["code", "=", "card"]]], { fields: ["id"], limit: 1, context: { active_test: false } });
  if (!pm) throw new Error("odoo: no payment method " + code);
  const [eur] = await odoo("res.currency", "search_read", [[["name", "=", "EUR"]]], { fields: ["id"], limit: 1 });
  const exists = await odoo("payment.transaction", "search_read", [[["provider_reference", "=", P.payment.mollie_id], ["provider_id", "=", prov.id]]], { fields: ["id"], limit: 1 });
  if (exists.length) return exists[0].id;
  // is_post_processed: Odoo's own post-processing would also e-mail the customer "Payment Done" (sale.mail_template_sale_payment_executed),
  // next to the shop's own confirmation. So the shop marks the transaction as processed and books the payment itself, exactly as
  // Odoo's post-processing does: an account.payment on the Mollie journal, linked to the transaction.
  const tx = await odoo("payment.transaction", "create", [{
    provider_id: prov.id, payment_method_id: pm.id, reference: o.number, provider_reference: P.payment.mollie_id,
    amount: P.payment.amount, currency_id: eur.id, partner_id: partner, operation: "online_redirect",
    sale_order_ids: [[6, 0, [so]]], state: "done", is_post_processed: true,
  }]);
  if (!skipPost) {
    try { await odooBookPayment(o, tx, prov.id, partner, P, eur.id); }
    catch (e) { await addEvent(o.id, { odoo_payment_error: String((e as Error).message).slice(0, 300) }); }
  }
  return tx;
}

// the Mollie journal and its payment method line, taken from the last payment Odoo itself booked for a Mollie transaction
async function odooBookPayment(o: any, tx: number, provId: number, partner: number, P: any, eurId: number) {
  const [prev] = await odoo("account.payment", "search_read", [[["payment_transaction_id.provider_id", "=", provId], ["state", "=", "posted"]]], { fields: ["journal_id", "payment_method_line_id"], order: "id desc", limit: 1 });
  const journal = prev?.journal_id?.[0] || 20, line = prev?.payment_method_line_id?.[0] || 25;
  const [pt] = await odoo("res.partner", "read", [[partner]], { fields: ["commercial_partner_id", "name"] });
  const pay = await odoo("account.payment", "create", [{
    payment_type: "inbound", partner_type: "customer", partner_id: pt?.commercial_partner_id?.[0] || partner, amount: P.payment.amount, currency_id: eurId,
    journal_id: journal, payment_method_line_id: line, payment_transaction_id: tx, ref: `${o.number} - ${pt?.name || ""} - ${P.payment.mollie_id}`,
  }]);
  await odoo("account.payment", "action_post", [[pay]]);
  try { await odoo("payment.transaction", "write", [[tx], { payment_id: pay }]); } catch (_) { /* the payment already carries the transaction */ }
  await addEvent(o.id, { odoo_payment: pay });
  return pay;
}

// book the Mollie payment on an order that is already in Odoo (when the first attempt failed); never twice
async function odooPayRetry(o: any) {
  if (o.test || !o.mollie_id || !o.odoo_id) throw new Bad("not_applicable");
  const [so] = await odoo("sale.order", "read", [[o.odoo_id]], { fields: ["partner_id", "state", "amount_total"] });
  if (!so || so.state === "cancel") throw new Bad("order_cancelled");
  const P = { payment: { provider: o.provider, mollie_id: o.mollie_id, method: o.pay_method || null, amount: Number(o.amount) } };
  const tx = await odooPaidTx(o, o.odoo_id, so.partner_id[0], P, so.state !== "sale" && so.state !== "done");
  await addEvent(o.id, { odoo_tx: tx, odoo_tx_retry: true });
  return { odoo_tx: tx };
}

async function createOrder(req: Request, b: any) {
  const q = await quote(b, { checkVat: true });
  if (q.buyer === "company" && q.vat && q.vatState === "invalid") throw new Bad("vat_invalid");
  if (q.buyer === "company" && q.vat && q.vatState === "unverified" && q.country !== "BE" && q.eu) throw new Bad("vat_unverified");
  const c = b.customer || {}, cust = { company: str(c.company), first: str(c.first, 80), last: str(c.last, 80), email: str(c.email, 160).toLowerCase(), phone: str(c.phone, 40), street: str(c.street), zip: str(c.zip, 20), city: str(c.city, 80) };
  const missing = (["first", "last", "email", "street", "zip", "city"] as const).filter((k) => !cust[k]);
  if (q.buyer === "company" && !cust.company) missing.push("company" as never);
  if (missing.length) throw new Bad("missing", missing.join(","));
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(cust.email)) throw new Bad("email");
  if (b.terms !== true) throw new Bad("terms");
  const lang = LANGS.includes(b.lang) ? b.lang : "en";
  const remind = b.remind === true;
  // pickup point chosen in the checkout with the Sendcloud picker. Same shape that Odoo keeps in sale.order.access_point_address.
  let point: Record<string, unknown> | null = null;
  if (q.deliv === "pickup") {
    const sp = (b.point && typeof b.point === "object") ? b.point : {};
    const id = Number(sp.id);
    if (!Number.isInteger(id) || id <= 0 || str(sp.country, 2).toUpperCase() !== q.country || !str(sp.name)) throw new Bad("point");
    const hours: Record<string, string[]> = {};
    const ft = (sp.formatted_opening_times && typeof sp.formatted_opening_times === "object") ? sp.formatted_opening_times : {};
    for (const d of ["0", "1", "2", "3", "4", "5", "6"]) hours[d] = (Array.isArray(ft[d]) ? ft[d] : []).slice(0, 4).map((x: unknown) => str(x, 20));
    point = { id, code: str(sp.code, 40), name: str(sp.name, 120), carrier: str(sp.carrier, 30).toLowerCase(), street: str(sp.street, 120), house_number: str(sp.house_number, 20),
      postal_code: str(sp.postal_code, 20), city: str(sp.city, 80), country: q.country, latitude: str(sp.latitude, 20), longitude: str(sp.longitude, 20),
      shop_type: sp.shop_type == null ? null : str(sp.shop_type, 30), general_shop_type: sp.general_shop_type == null ? null : str(sp.general_shop_type, 30), formatted_opening_times: hours };
  }
  const origin = req.headers.get("origin") || ""; const site = ORIGINS.includes(origin) ? origin : ORIGINS[0];
  if (MOLLIE && !MOLLIE.startsWith("test_") && !ALLOW_LIVE) throw new Bad("live_key_refused", "A live Mollie key is set but live payments are not switched on.");
  const provider = MOLLIE ? "mollie" : "simulator", test = !(MOLLIE.startsWith("live_") && ALLOW_LIVE);
  const token = hex(20); let number = orderNumber(), row: any = null;
  for (let i = 0; i < 4 && !row; i++) {
    const { data, error } = await db.from("evck_orders").insert({ number, token, status: "open", reminder_optin: remind, reminder_optin_at: remind ? new Date().toISOString() : null, reminder_text: remind ? `remind-v1-${lang}` : null, provider, test, amount: q.total, currency: "EUR", lang, country: q.country, buyer: q.buyer, email: cust.email, customer: cust, items: q.lines, totals: { ...q, point }, pay_choice: str(b.pay, 30) }).select().single();
    if (error) { if (String(error.message).includes("duplicate")) { number = orderNumber(); continue; } throw new Error(error.message); }
    row = data;
  }
  if (!row) throw new Error("could not create order");
  const back = `${site}/${lang}/order-confirmed/?o=${token}`;
  if (provider === "simulator") return { number, token, provider, checkoutUrl: `${site}/${lang}/test-payment/?o=${token}`, total: q.total };
  const body: Record<string, unknown> = { amount: { currency: "EUR", value: q.total.toFixed(2) }, description: `EVChargeking ${number}`, redirectUrl: back, webhookUrl: `${FN_URL}/mollie-webhook`, locale: MLOCALE[lang], metadata: { order: number } };
  const method = PAYMAP[str(b.pay, 30)]; let res = await mollie("/payments", { method: "POST", body: JSON.stringify(method ? { ...body, method } : body) });
  if (!res.ok && method) res = await mollie("/payments", { method: "POST", body: JSON.stringify(body) });   // method not active on the account: let Mollie show its own list
  if (!res.ok) { await setStatus(row, "failed"); await addEvent(row.id, { mollie_error: res.j?.detail || res.status }); throw new Bad("payment_start", res.j?.detail || "Mollie refused the payment"); }
  await db.from("evck_orders").update({ mollie_id: res.j.id }).eq("id", row.id);
  return { number, token, provider, checkoutUrl: res.j?._links?.checkout?.href, total: q.total };
}
// payment methods switched on in Mollie, as the checkout's own keys (Google Pay sits on Mollie's card page); cached 10 minutes per country
const MKEY: Record<string, string[]> = { creditcard: ["card", "googlepay"], applepay: ["applepay"], ideal: ["ideal"], bancontact: ["bancontact"], kbc: ["kbc"], paypal: ["paypal"], banktransfer: ["transfer"],
  klarna: ["klarna"], klarnapaylater: ["klarna"], klarnapaynow: ["klarna"], klarnasliceit: ["klarna"], eps: ["eps"], mobilepay: ["mobilepay"], trustly: ["trustly"], twint: ["twint"], blik: ["blik"], przelewy24: ["p24"], satispay: ["satispay"] };
const METHODS: Record<string, { at: number; v: string[] }> = {};
async function activeMethods(country: string) {
  const c = /^[A-Z]{2}$/.test(country) ? country : "BE";
  if (METHODS[c] && Date.now() - METHODS[c].at < 600000) return METHODS[c].v;
  if (!MOLLIE) return ["card"];
  const r = await mollie(`/methods?billingCountry=${c}&includeWallets=applepay&sequenceType=oneoff`);
  if (!r.ok) throw new Error("mollie methods " + r.status);
  const v = [...new Set(((r.j?._embedded?.methods || []) as any[]).flatMap((m) => MKEY[m.id] || []))];
  METHODS[c] = { at: Date.now(), v }; return v;
}
const MSTATUS: Record<string, string> = { paid: "paid", authorized: "paid", open: "open", pending: "pending", failed: "failed", canceled: "canceled", expired: "expired" };
async function syncMollie(o: any) {
  if (!o.mollie_id || !MOLLIE) return o.status;
  const res = await mollie("/payments/" + o.mollie_id); if (!res.ok) return o.status;
  const st = MSTATUS[res.j.status] || o.status; await setStatus(o, st, { pay_method: res.j.method || null }); return o.status === "paid" ? "paid" : st;
}
async function statusOf(token: string) {
  const { data: o } = await db.from("evck_orders").select("*").eq("token", token).maybeSingle();
  if (!o) throw new Bad("not_found");
  let status = o.status; if (o.provider === "mollie" && ["open", "pending"].includes(o.status)) status = await syncMollie(o);
  return { number: o.number, status, provider: o.provider, test: o.test, total: Number(o.amount), currency: o.currency, lang: o.lang, country: o.country, lines: (o.items || []).map((l: any) => ({ pid: l.pid, name: l.name, options: l.options, qty: l.qty })),
    point: o.totals?.point ? { name: o.totals.point.name, street: o.totals.point.street, house_number: o.totals.point.house_number, postal_code: o.totals.point.postal_code, city: o.totals.point.city } : null, email: String(o.email).replace(/^(.).*(@.*)$/, "$1***$2") };
}

// ---------- customer e-mails (Mailgun, EU) and documents (Van Beirs PDF service, template EVChargeking/document) ----------
// Every customer e-mail goes out through Mailgun from noreply@evchargeking.com, in the house style of the PDF documents.
// The PDFs are rendered by the PDF service (Bunny container) from the Nextcloud template "EVChargeking/document"
// and saved on Nextcloud under Documents/evchargeking/… ; the same bytes are attached to the e-mail.
// Odoo sends nothing to customers, except the Peppol e-invoice to Belgian companies (those get no PDF invoice mail).
//
//   order paid                     -> confirmation mail + Orderbevestiging PDF                 (onPaid)
//   invoice posted in Odoo         -> invoice mail + Factuur PDF (not for Belgian companies)    (docsSync, every 15 min)
//   delivery done in Odoo          -> shipped mail with DPD tracking + Leveringsbon PDF        (docsSync)
//   credit note posted in Odoo     -> refund mail + Creditnota PDF                             (docsSync)
//   open invoice paid later        -> payment mail + Betalingsbevestiging PDF                  (docsSync)
//   unfinished checkout (opt-in)   -> one reminder, no attachment                              (reminderRun)
//
// Secrets: EVCK_MAILGUN_KEY (sending key of mg.evchargeking.com), EVCK_MAILGUN_DOMAIN (mg.evchargeking.com); EVCK_PDF_KEY (REST key of the PDF service).
// NOT MAILGUN_API_KEY / MAILGUN_DOMAIN: those belong to the Belinus portal functions in the same project (mg.belinus.com).
// Optional: EVCK_MAILGUN_FROM, EVCK_MAILGUN_BASE (default EU API), EVCK_MAIL_BCC (internal copy of every customer e-mail, comma-separated), EVCK_SITE_URL, EVCK_PDF_URL.
// Without the Mailgun secrets nothing is sent; without EVCK_PDF_KEY mails go out without attachment (logged on the order).
const MG = { key: Deno.env.get("EVCK_MAILGUN_KEY") || "", domain: Deno.env.get("EVCK_MAILGUN_DOMAIN") || "", from: Deno.env.get("EVCK_MAILGUN_FROM") || "EVChargeking <noreply@evchargeking.com>",
  base: (Deno.env.get("EVCK_MAILGUN_BASE") || "https://api.eu.mailgun.net").replace(/\/+$/, ""), bcc: Deno.env.get("EVCK_MAIL_BCC") || "" };
const MAIL_ON = !!(MG.key && MG.domain);
const PDF = { url: (Deno.env.get("EVCK_PDF_URL") || "https://mc-o3dciawlm0.bunny.run").replace(/\/+$/, ""), key: Deno.env.get("EVCK_PDF_KEY") || "" };
const SITE = (Deno.env.get("EVCK_SITE_URL") || "https://evchargeking-website.b-cdn.net").replace(/\/+$/, "");
const REPLY_TO = "service@evchargeking.com";
const BRAND = "#080dd4";
type Att = { name: string; bytes: Uint8Array };
// Until mg.evchargeking.com has delivered once (mail health check), customer mails go out through the verified Belinus
// domain of the portal functions (MAILGUN_API_KEY / MAILGUN_DOMAIN, read only) as "EVChargeking <noreply@belinus.com>".
const FB = { key: Deno.env.get("MAILGUN_API_KEY") || "", domain: Deno.env.get("MAILGUN_DOMAIN") || "", from: "EVChargeking <noreply@belinus.com>" };
let okCache = { v: false, at: 0 };
async function evckReady() {
  if (Date.now() - okCache.at > 120000) { const { data } = await db.rpc("evck_setting", { p_k: "mail_ok_at" }); okCache = { v: !!data, at: Date.now() }; }
  return okCache.v;
}
async function sendMail(m: { to: string; subject: string; html: string; text: string; tag: string; bcc?: string; att?: Att[] }, own = false) {
  if (!MAIL_ON) return { sent: false, reason: "mail_not_configured" };
  let key = MG.key, domain = MG.domain, from = MG.from, via = MG.domain;
  if (!own && FB.key && FB.domain && !(await evckReady())) { key = FB.key; domain = FB.domain; from = FB.from; via = FB.domain; }
  const f = new FormData();
  f.append("from", from); f.append("to", m.to); f.append("subject", m.subject); f.append("html", m.html); f.append("text", m.text);
  f.append("h:Reply-To", REPLY_TO); f.append("o:tag", m.tag); f.append("o:tracking", "no");
  if (m.bcc) f.append("bcc", m.bcc);
  for (const a of m.att || []) f.append("attachment", new Blob([a.bytes], { type: "application/pdf" }), a.name);
  const r = await fetch(`${MG.base}/v3/${domain}/messages`, { method: "POST", body: f, signal: AbortSignal.timeout(30000), headers: { authorization: "Basic " + btoa("api:" + key) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`mailgun ${r.status} (${via}): ${j?.message || ""}`.slice(0, 300));
  return { sent: true, id: j.id, via };
}
const DOCFOLDER: Record<string, string> = { orderbevestiging: "Orderbevestigingen", leveringsbon: "Leveringsbonnen", factuur: "Facturen", creditnota: "Creditnotas", betalingsbevestiging: "Betalingen" };
const DOCFILE: Record<string, string> = { orderbevestiging: "Orderbevestiging", leveringsbon: "Leveringsbon", factuur: "Factuur", creditnota: "Creditnota", betalingsbevestiging: "Betalingsbevestiging" };
// render one document with the PDF service; it is saved on Nextcloud by the template's own output rule
async function renderDoc(kind: string, data: Record<string, unknown>): Promise<Att & { path: string | null }> {
  if (!PDF.key) throw new Error("pdf: EVCK_PDF_KEY not set");
  const name = `${DOCFILE[kind]}-${String(data.number).replace(/\//g, "-")}.pdf`;
  const r = await fetch(`${PDF.url}/api/render`, { method: "POST", signal: AbortSignal.timeout(60000), headers: { "x-api-key": PDF.key, "content-type": "application/json" },
    body: JSON.stringify({ template: "EVChargeking/document", data: { ...data, kind }, save_to: `Documents/evchargeking/${DOCFOLDER[kind]}/${name}` }) });
  if (!r.ok) throw new Error(`pdf ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return { name, bytes: new Uint8Array(await r.arrayBuffer()), path: r.headers.get("x-pdf-path") };
}

type ML = "nl" | "fr" | "en";
const mlang = (l: string): ML => (l === "nl" || l === "fr" ? l : "en");
const MT: Record<ML, Record<string, string>> = {
  nl: {
    hi: "Hallo {name},", help: "Vragen? Antwoord gewoon op deze e-mail of schrijf naar {mail}.",
    c_subj: "Bedankt voor je bestelling {n}", c_pre: "We hebben je betaling ontvangen.",
    c_p1: "Bedankt voor je bestelling bij EVChargeking. We hebben je betaling goed ontvangen en gaan meteen aan de slag.",
    c_p2: "Je orderbevestiging zit als pdf bij deze e-mail. Zodra je pakket vertrekt, krijg je een e-mail met de DPD-trackingcode.",
    i_subj: "Je factuur {n}", i_pre: "Je factuur van EVChargeking.", i_p1: "In de bijlage vind je factuur {n} voor je bestelling {o}.", i_paid: "Deze factuur is al volledig betaald; je hoeft niets meer te doen.",
    i_open: "Je kunt de factuur betalen vóór {d}. De betaalgegevens staan op de factuur.",
    s_subj: "Je bestelling {o} is onderweg", s_pre: "Je pakket is vertrokken.", s_p1: "Goed nieuws: je bestelling {o} heeft ons magazijn verlaten. De leveringsbon zit in de bijlage.",
    s_track: "Volg je pakket", s_code: "DPD-trackingcode: {c}", s_pick: "Je pakket wordt geleverd aan je afhaalpunt. Je krijgt van DPD bericht zodra je het kunt ophalen.",
    r_subj: "Creditnota {n} voor je bestelling {o}", r_pre: "We betalen je terug.", r_p1: "We hebben creditnota {n} voor je opgemaakt. Die zit in de bijlage.",
    r_p2: "Het bedrag van {a} wordt teruggestort via de betaalwijze die je bij je bestelling gebruikte. Je hoeft niets te doen.",
    p_subj: "Betaling ontvangen voor {n}", p_pre: "Bedankt voor je betaling.", p_p1: "We hebben je betaling van {a} goed ontvangen. De betalingsbevestiging zit in de bijlage.",
    a_subj: "Je bestelling bij EVChargeking is nog niet afgerond", a_pre: "Je winkelmand staat nog voor je klaar.", a_p1: "Je was een bestelling aan het plaatsen, maar de betaling is niet afgerond. Je winkelmand staat nog voor je klaar.",
    a_btn: "Bestelling afronden", a_p2: "Liever niet? Dan hoef je niets te doen. Dit is de enige herinnering die je krijgt.", unsub: "Geen herinneringen meer",
    order: "Bestelling", total: "Totaal", view: "Bekijk je bestelling",
    withdraw: "Je hebt 14 dagen bedenktijd na ontvangst, ook voor kabels op maat.", terms: "Algemene voorwaarden", terms_b: "Algemene voorwaarden voor zakelijke klanten",
    foot: "EVChargeking · Some BV · Probastraat 21, 2235 Westmeerbeek (Hulshout), België · btw BE 0829.249.337 · een bedrijf van de Belinus-groep",
    why_a: "Je krijgt deze e-mail omdat je bij het afrekenen koos voor één herinnering.", why: "Je krijgt deze e-mail over je bestelling op evchargeking.com.",
  },
  fr: {
    hi: "Bonjour {name},", help: "Une question ? Répondez simplement à cet e-mail ou écrivez à {mail}.",
    c_subj: "Merci pour votre commande {n}", c_pre: "Nous avons bien reçu votre paiement.",
    c_p1: "Merci pour votre commande chez EVChargeking. Nous avons bien reçu votre paiement et nous nous mettons au travail.",
    c_p2: "Votre confirmation de commande est jointe en PDF. Dès que votre colis part, vous recevez un e-mail avec le code de suivi DPD.",
    i_subj: "Votre facture {n}", i_pre: "Votre facture EVChargeking.", i_p1: "Vous trouverez en pièce jointe la facture {n} pour votre commande {o}.", i_paid: "Cette facture est déjà entièrement payée ; vous n'avez plus rien à faire.",
    i_open: "Vous pouvez régler la facture avant le {d}. Les coordonnées de paiement figurent sur la facture.",
    s_subj: "Votre commande {o} est en route", s_pre: "Votre colis est parti.", s_p1: "Bonne nouvelle : votre commande {o} a quitté notre entrepôt. Le bon de livraison est joint.",
    s_track: "Suivre mon colis", s_code: "Code de suivi DPD : {c}", s_pick: "Votre colis sera livré à votre point relais. DPD vous préviendra dès qu'il pourra être retiré.",
    r_subj: "Note de crédit {n} pour votre commande {o}", r_pre: "Nous vous remboursons.", r_p1: "Nous avons établi la note de crédit {n}. Elle est jointe à cet e-mail.",
    r_p2: "Le montant de {a} vous sera remboursé via le moyen de paiement utilisé lors de votre commande. Vous n'avez rien à faire.",
    p_subj: "Paiement reçu pour {n}", p_pre: "Merci pour votre paiement.", p_p1: "Nous avons bien reçu votre paiement de {a}. La confirmation de paiement est jointe.",
    a_subj: "Votre commande chez EVChargeking n'est pas encore finalisée", a_pre: "Votre panier vous attend toujours.", a_p1: "Vous étiez en train de passer commande, mais le paiement n'a pas abouti. Votre panier vous attend toujours.",
    a_btn: "Finaliser ma commande", a_p2: "Pas intéressé ? Vous n'avez rien à faire. C'est le seul rappel que vous recevrez.", unsub: "Ne plus recevoir de rappels",
    order: "Commande", total: "Total", view: "Voir votre commande",
    withdraw: "Vous disposez de 14 jours de rétractation après réception, y compris pour les câbles sur mesure.", terms: "Conditions générales", terms_b: "Conditions générales pour clients professionnels",
    foot: "EVChargeking · Some BV · Probastraat 21, 2235 Westmeerbeek (Hulshout), Belgique · TVA BE 0829.249.337 · une société du groupe Belinus",
    why_a: "Vous recevez cet e-mail car vous avez demandé un rappel lors de votre commande.", why: "Vous recevez cet e-mail au sujet de votre commande sur evchargeking.com.",
  },
  en: {
    hi: "Hello {name},", help: "Questions? Just reply to this e-mail or write to {mail}.",
    c_subj: "Thank you for your order {n}", c_pre: "We have received your payment.",
    c_p1: "Thank you for ordering from EVChargeking. We have received your payment and are getting to work.",
    c_p2: "Your order confirmation is attached as a PDF. As soon as your parcel leaves, you get an e-mail with the DPD tracking code.",
    i_subj: "Your invoice {n}", i_pre: "Your EVChargeking invoice.", i_p1: "Attached is invoice {n} for your order {o}.", i_paid: "This invoice has already been paid in full; there is nothing more to do.",
    i_open: "Please pay the invoice before {d}. The payment details are on the invoice.",
    s_subj: "Your order {o} is on its way", s_pre: "Your parcel has left.", s_p1: "Good news: your order {o} has left our warehouse. The delivery note is attached.",
    s_track: "Track my parcel", s_code: "DPD tracking code: {c}", s_pick: "Your parcel goes to your pickup point. DPD lets you know as soon as you can collect it.",
    r_subj: "Credit note {n} for your order {o}", r_pre: "We are refunding you.", r_p1: "We have issued credit note {n}. It is attached to this e-mail.",
    r_p2: "The amount of {a} is refunded through the payment method you used for your order. There is nothing you need to do.",
    p_subj: "Payment received for {n}", p_pre: "Thank you for your payment.", p_p1: "We have received your payment of {a}. The payment confirmation is attached.",
    a_subj: "Your EVChargeking order is not finished yet", a_pre: "Your basket is still waiting for you.", a_p1: "You were placing an order, but the payment was not completed. Your basket is still waiting for you.",
    a_btn: "Finish my order", a_p2: "Not interested? Then there is nothing to do. This is the only reminder you will get.", unsub: "No more reminders",
    order: "Order", total: "Total", view: "View your order",
    withdraw: "You have 14 days to withdraw after receipt, made-to-order cables included.", terms: "Terms and conditions", terms_b: "Terms and conditions for business customers",
    foot: "EVChargeking · Some BV · Probastraat 21, 2235 Westmeerbeek (Hulshout), Belgium · VAT BE 0829.249.337 · a company of the Belinus group",
    why_a: "You get this e-mail because you asked for one reminder at checkout.", why: "You get this e-mail about your order on evchargeking.com.",
  },
};
// labels used inside the PDF data (the template carries its own headings)
const DL: Record<ML, Record<string, string>> = {
  nl: { ship: "Verzending", home: "Levering aan huis", pickup: "Levering aan afhaalpunt", paid: "betaald", via: "via Mollie", lang: "Nederlands", country: { BE: "België", NL: "Nederland", FR: "Frankrijk", DE: "Duitsland", LU: "Luxemburg" } as any,
    vat: "Btw {r}%", base: "Maatstaf van heffing {r}%", inv_total: "Factuurtotaal: {a} incl. btw.", thanks: "Bedankt voor je bestelling. Je ontvangt een e-mail met de DPD-trackingcode zodra je pakket vertrekt.",
    refund_to: "Op de oorspronkelijke betaalwijze", refund_when: "Binnen 5 werkdagen", cn_msg: "Deze creditnota vermindert factuur {i} met {a} incl. btw. Het bedrag wordt teruggestort via de betaalwijze die je bij je bestelling gebruikte; je hoeft niets te doen.", parcel: "1 pakket", reason: "Terugbetaling" },
  fr: { ship: "Expédition", home: "Livraison à domicile", pickup: "Livraison en point relais", paid: "payé", via: "via Mollie", lang: "Français", country: { BE: "Belgique", NL: "Pays-Bas", FR: "France", DE: "Allemagne", LU: "Luxembourg" } as any,
    vat: "TVA {r} %", base: "Base imposable {r} %", inv_total: "Total de la facture : {a} TVAC.", thanks: "Merci pour votre commande. Vous recevrez un e-mail avec le code de suivi DPD dès que votre colis sera expédié.",
    refund_to: "Sur le moyen de paiement d'origine", refund_when: "Sous 5 jours ouvrables", cn_msg: "Cette note de crédit réduit la facture {i} de {a} TVAC. Le montant est remboursé via le moyen de paiement utilisé lors de votre commande ; vous n'avez rien à faire.", parcel: "1 colis", reason: "Remboursement" },
  en: { ship: "Shipping", home: "Home delivery", pickup: "Delivery to pickup point", paid: "paid", via: "via Mollie", lang: "English", country: { BE: "Belgium", NL: "Netherlands", FR: "France", DE: "Germany", LU: "Luxembourg", GB: "United Kingdom" } as any,
    vat: "VAT {r}%", base: "Taxable amount {r}%", inv_total: "Invoice total: {a} incl. VAT.", thanks: "Thank you for your order. You will get an e-mail with the DPD tracking code as soon as your parcel leaves.",
    refund_to: "To the original payment method", refund_when: "Within 5 working days", cn_msg: "This credit note reduces invoice {i} by {a} incl. VAT. The amount is refunded through the payment method you used for your order; there is nothing you need to do.", parcel: "1 parcel", reason: "Refund" },
};
const PAYNAME: Record<string, string> = { creditcard: "Card", bancontact: "Bancontact", ideal: "iDEAL", paypal: "PayPal", applepay: "Apple Pay", googlepay: "Google Pay", klarna: "Klarna", banktransfer: "Bank transfer", kbc: "KBC/CBC", belfius: "Belfius", eps: "EPS", przelewy24: "Przelewy24", twint: "TWINT", trustly: "Trustly", satispay: "Satispay", mobilepay: "MobilePay", blik: "BLIK", simulator: "Test" };
const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? "");
const h = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const num = (n: number, l: ML) => { const s = Math.abs(Number(n) || 0).toFixed(2).split("."), sep = l === "en" ? [",", "."] : [".", ","];
  return (Number(n) < 0 ? "– " : "") + s[0].replace(/\B(?=(\d{3})+(?!\d))/g, sep[0]) + sep[1] + s[1]; };
const eur = (n: number, l: ML) => (Number(n) < 0 ? "– € " + num(-n, l) : "€ " + num(n, l));
const dmy = (v: unknown) => { const d = v ? new Date(String(v).length <= 10 ? String(v) + "T12:00:00Z" : String(v)) : new Date();
  return d.toLocaleDateString("nl-BE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Brussels" }).replace(/\//g, "-"); };
const rate = (r: number, l: ML) => String(r).replace(".", l === "en" ? "." : ",");
const countryName = (c: string, l: ML) => DL[l].country[c] || c;
const fullName = (c: any) => `${c.first || ""} ${c.last || ""}`.trim();

// one layout for every mail, mirroring the PDF documents: white page, logo, blue rule, grey info boxes, footer with the legal line
function layout(l: ML, pre: string, body: string, why: string, extraFoot = "") {
  return `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>EVChargeking</title></head>
<body style="margin:0;padding:0;background:#f5f6f7;font-family:'Arial Nova','Helvetica Neue',Helvetica,Arial,sans-serif;color:#0a0c0f">
<div style="display:none;max-height:0;overflow:hidden">${h(pre)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f7"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px">
<tr><td style="padding:26px 30px 0"><a href="${SITE}/${l}/"><img src="${SITE}/img/logo.png" width="190" alt="EVChargeking" style="display:block;width:190px;height:auto;border:0"></a></td></tr>
<tr><td style="padding:16px 30px 0"><div style="height:2px;background:${BRAND};line-height:2px;font-size:0">&nbsp;</div></td></tr>
<tr><td style="padding:24px 30px 6px;font-size:15px;line-height:1.55">${body}</td></tr>
<tr><td style="padding:10px 30px 28px;font-size:13px;line-height:1.5;color:#5a6370">${fill(MT[l].help, { mail: `<a href="mailto:${REPLY_TO}" style="color:${BRAND}">${REPLY_TO}</a>` })}</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px"><tr><td style="padding:16px 30px;font-size:11px;line-height:1.55;color:#5a6370;text-align:center">${h(why)}${extraFoot}<br>${h(MT[l].foot)}</td></tr></table>
</td></tr></table></body></html>`;
}
const btn = (href: string, label: string) => `<p style="margin:22px 0"><a href="${h(href)}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:700;font-size:14px">${h(label)}</a></p>`;
const p = (s: string, extra = "") => `<p style="margin:0 0 12px${extra}">${s}</p>`;
const hello = (l: ML, name: string) => `<h1 style="font-size:22px;font-weight:300;margin:0 0 14px">${h(fill(MT[l].hi, { name }))}</h1>`;
// grey box with label/value pairs, like the meta row on the documents
const facts = (rows: [string, string][]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f7;border-radius:8px;margin:6px 0 14px"><tr>${rows.map(([a, b]) => `<td valign="top" style="padding:10px 12px;font-size:12px;color:#5a6370">${h(a).toUpperCase()}<br><span style="font-size:15px;color:#0a0c0f">${b}</span></td>`).join("")}</tr></table>`;
const mailText = (l: ML, name: string, parts: string[]) => [fill(MT[l].hi, { name }), "", ...parts, "", fill(MT[l].help, { mail: REPLY_TO }), "", MT[l].foot].join("\n");
const termsLink = (o: any, l: ML) => { const biz = o.totals?.buyer === "company"; const u = `${SITE}/${o.lang}/${biz ? "terms-business" : "terms"}/`;
  return { biz, u, html: `<p style="font-size:13px;color:#5a6370;margin:0">${biz ? "" : h(MT[l].withdraw) + " "}<a href="${h(u)}" style="color:${BRAND}">${h(biz ? MT[l].terms_b : MT[l].terms)}</a></p>` }; };

// ---- document data (same shape as the template's samples) ----
function custBlock(o: any, l: ML) { const c = o.customer || {}, q = o.totals || {};
  return { name: c.company || fullName(c), lines: [...(c.company ? [fullName(c)] : []), c.street, `${c.zip} ${c.city}`, countryName(o.country, l)].filter(Boolean), vat: q.vat || null }; }
function delivBlock(o: any, l: ML) { const c = o.customer || {}, pt = o.totals?.point;
  return pt ? { name: pt.name, lines: [`${pt.street} ${pt.house_number}`.trim(), `${pt.postal_code} ${pt.city}`, countryName(o.country, l)], pickup: true }
    : { name: fullName(c), lines: [c.street, `${c.zip} ${c.city}`, countryName(o.country, l)], pickup: false }; }
function orderDoc(o: any, soName: string) {
  const l = mlang(o.lang), q = o.totals || {}, D = DL[l], vr = q.rate || 0, c = o.customer || {};
  const lines = (o.items || []).map((x: any) => ({ name: x.name, sub: (x.options || []).join(" · ") || null, qty: String(x.qty), unit: num(x.unitEx, l), vat: rate(vr, l) + "%", net: num(x.lineEx, l) }));
  lines.push({ name: `${D.ship} ${q.deliv === "pickup" ? "DPD Pickup Point" : "DPD Shipping"}`, sub: q.deliv === "pickup" ? D.pickup : D.home, qty: "1", unit: num(q.ship, l), vat: rate(vr, l) + "%", net: num(q.ship, l) });
  return { lang: l, buyer: q.buyer, number: soName || o.number, order_date: dmy(o.paid_at || o.created_at), webshop_ref: o.number, customer_ref: null,
    payment_status: `${PAYNAME[o.pay_method] || "Mollie"} · ${D.paid}`, customer: custBlock(o, l), delivery: delivBlock(o, l),
    contact: { email: o.email, phone: c.phone || null, language: D.lang }, lines, net: eur(q.sub + q.ship, l),
    vat_lines: [[q.reverse ? fill(D.vat, { r: "0" }) : fill(D.vat, { r: rate(vr, l) }), eur(q.vatAmount, l)]], total: eur(Number(o.amount), l), message: D.thanks };
}

// ---- mails ----
async function withDoc(o: any, kind: string, data: any): Promise<{ att: Att[]; note: Record<string, unknown> }> {
  try { const d = await renderDoc(kind, data); return { att: [{ name: d.name, bytes: d.bytes }], note: { doc: d.name, nc: d.path } }; }
  catch (e) { return { att: [], note: { doc_error: String((e as Error).message).slice(0, 200) } }; }
}
async function mailOnce(o: any, key: string, build: () => Promise<{ to: string; subject: string; html: string; text: string; tag: string; att?: Att[]; note?: Record<string, unknown> }>) {
  const { data: cur } = await db.from("evck_orders").select("events").eq("id", o.id).single();
  if ((cur?.events || []).some((e: any) => e.mail === key && e.mail_id)) return false;            // never twice
  if (!o.email) return false;
  try { const m = await build(); const r = await sendMail({ ...m, bcc: MG.bcc || undefined });
    await addEvent(o.id, r.sent ? { mail: key, mail_id: r.id, via: (r as any).via, ...(m.note || {}) } : { mail: key, skipped: r.reason }); return r.sent; }
  catch (e) { await addEvent(o.id, { mail: key, mail_error: String((e as Error).message).slice(0, 300) }); return false; }
}
async function sendConfirm(o: any) {
  await mailOnce(o, "confirmation", async () => {
    const l = mlang(o.lang), T = MT[l], c = o.customer || {}, so = o.odoo_name || "";
    const { att, note } = await withDoc(o, "orderbevestiging", orderDoc(o, so));
    return { ...confirmMail(o), att, note };
  });
}
// ---- the e-mails themselves (also used for the previews in the admin portal)
const nameOf = (o: any) => (o.customer || {}).first || (o.customer || {}).company || "";
function confirmMail(o: any) {
  const l = mlang(o.lang), T = MT[l], name = nameOf(o);
  const tl = termsLink(o, l), view = `${SITE}/${o.lang}/order-confirmed/?o=${o.token}`;
  const body = hello(l, name) + p(h(T.c_p1)) + p(h(T.c_p2)) + facts([[T.order, h(o.number)], [T.total, eur(Number(o.amount), l)]]) + btn(view, T.view) + tl.html;
  return { to: o.email, subject: fill(T.c_subj, { n: o.number }), html: layout(l, T.c_pre, body, T.why), text: mailText(l, name, [T.c_p1, T.c_p2, "", `${T.order}: ${o.number} · ${T.total}: ${eur(Number(o.amount), l)}`, `${T.view}: ${view}`, `${tl.biz ? T.terms_b : T.terms}: ${tl.u}`]), tag: "order-confirmation" };
}
function shippedMail(o: any, soName: string, pk: any) {
  const l = mlang(o.lang), T = MT[l], name = nameOf(o), track = pk.carrier_tracking_url || "", pick = o.totals?.deliv === "pickup";
  const body = hello(l, name) + p(h(fill(T.s_p1, { o: soName }))) + (pick ? p(h(T.s_pick)) : "") + (pk.carrier_tracking_ref ? facts([[T.order, h(soName)], ["DPD", h(pk.carrier_tracking_ref)]]) : "") + (track ? btn(track, T.s_track) : "");
  return { to: o.email, subject: fill(T.s_subj, { o: soName }), html: layout(l, T.s_pre, body, T.why), text: mailText(l, name, [fill(T.s_p1, { o: soName }), ...(pick ? [T.s_pick] : []), ...(pk.carrier_tracking_ref ? [fill(T.s_code, { c: pk.carrier_tracking_ref })] : []), ...(track ? [`${T.s_track}: ${track}`] : [])]), tag: "shipped" };
}
function invoiceMail(o: any, soName: string, m: any, paid: boolean) {
  const l = mlang(o.lang), T = MT[l], name = nameOf(o), tl = termsLink(o, l);
  const body = hello(l, name) + p(h(fill(T.i_p1, { n: m.name, o: soName }))) + p(h(paid ? T.i_paid : fill(T.i_open, { d: dmy(m.invoice_date_due) }))) + facts([[T.order, h(soName)], [T.total, eur(m.amount_total, l)]]) + tl.html;
  return { to: o.email, subject: fill(T.i_subj, { n: m.name }), html: layout(l, T.i_pre, body, T.why), text: mailText(l, name, [fill(T.i_p1, { n: m.name, o: soName }), paid ? T.i_paid : fill(T.i_open, { d: dmy(m.invoice_date_due) })]), tag: "invoice" };
}
function paymentMail(o: any, m: any) {
  const l = mlang(o.lang), T = MT[l], name = nameOf(o);
  const body = hello(l, name) + p(h(fill(T.p_p1, { a: eur(m.amount_total, l) })));
  return { to: o.email, subject: fill(T.p_subj, { n: m.name }), html: layout(l, T.p_pre, body, T.why), text: mailText(l, name, [fill(T.p_p1, { a: eur(m.amount_total, l) })]), tag: "payment" };
}
function refundMail(o: any, soName: string, m: any) {
  const l = mlang(o.lang), T = MT[l], name = nameOf(o);
  const body = hello(l, name) + p(h(fill(T.r_p1, { n: m.name }))) + p(h(fill(T.r_p2, { a: eur(m.amount_total, l) }))) + facts([[T.order, h(soName)], [T.total, eur(m.amount_total, l)]]);
  return { to: o.email, subject: fill(T.r_subj, { n: m.name, o: soName }), html: layout(l, T.r_pre, body, T.why), text: mailText(l, name, [fill(T.r_p1, { n: m.name }), fill(T.r_p2, { a: eur(m.amount_total, l) })]), tag: "refund" };
}
function reminderMail(o: any) {
  const l = mlang(o.lang), T = MT[l], c = o.customer || {};
  const resume = `${SITE}/${o.lang}/checkout/?resume=${o.token}`, unsub = `${FN_URL}/unsubscribe?o=${o.token}`;
  const lines = (o.items || []).map((x: any) => `<li style="margin:4px 0">${x.qty}× ${h(x.name)}${(x.options || []).length ? ` <span style="color:#5a6370">(${h(x.options.join(" · "))})</span>` : ""}</li>`).join("");
  const body = hello(l, c.first || "") + p(h(T.a_p1)) + `<ul style="padding-left:18px;margin:0 0 6px">${lines}</ul>` + btn(resume, T.a_btn) + `<p style="font-size:13px;color:#5a6370;margin:0">${h(T.a_p2)}</p>`;
  return { to: o.email, subject: T.a_subj, html: layout(l, T.a_pre, body, T.why_a, ` <a href="${h(unsub)}" style="color:#5a6370">${h(T.unsub)}</a>.`),
    text: mailText(l, c.first || "", [T.a_p1, "", ...(o.items || []).map((x: any) => `${x.qty}× ${x.name}`), "", `${T.a_btn}: ${resume}`, "", T.a_p2, `${T.unsub}: ${unsub}`]), tag: "checkout-reminder" };
}

// ---- samples for the admin portal (made-up customer; nothing is sent, nothing is read from Odoo)
function sampleOrder(lang: string, buyer = "private") {
  const lt = mlang(lang), co = { BE: "BE" };
  const lines = [{ pid: 98, name: "Type 2 laadkabel, driefasig 32A – 22kW", options: ["5 m"], qty: 1, unitEx: 176.21, lineEx: 176.21 }, { pid: 101, name: "Draagtas", options: [], qty: 1, unitEx: 8.22, lineEx: 8.22 }];
  const sub = 184.43, ship = 8.80, vat = Math.round((sub + ship) * 21) / 100;
  return { id: "sample", number: "EVT261130-1234", token: "voorbeeld", lang, country: co.BE, email: "jan.peeters@voorbeeld.be", amount: Math.round((sub + ship + vat) * 100) / 100, pay_method: "bancontact",
    mollie_id: "tr_voorbeeld", odoo_name: "S02401", paid_at: new Date().toISOString(), created_at: new Date().toISOString(), items: lines,
    customer: { first: "Jan", last: "Peeters", company: buyer === "company" ? "Peeters Elektro BV" : "", street: "Kerkstraat 12", zip: "2000", city: "Antwerpen", phone: "0470 00 00 00" },
    totals: { buyer, vat: buyer === "company" ? "BE0123456789" : "", deliv: "home", sub, ship, rate: 21, vatAmount: vat, reverse: false, point: null } };
}
function sampleMove(o: any, kind: "factuur" | "creditnota") {
  return { name: kind === "factuur" ? "F2026/00412" : "CN2026/00031", amount_total: o.amount, amount_untaxed: o.totals.sub + o.totals.ship, amount_tax: o.totals.vatAmount, amount_residual: 0, payment_state: "paid",
    invoice_date: new Date().toISOString().slice(0, 10), invoice_date_due: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10), invoice_origin: o.odoo_name, payment_reference: "+++412/0260/00425+++", reversed_entry_id: kind === "creditnota" ? [1, "F2026/00412"] : false, ref: "" };
}
function sampleMail(kind: string, lang: string) {
  const o = sampleOrder(lang);
  if (kind === "confirmation") return confirmMail(o);
  if (kind === "shipped") return shippedMail(o, o.odoo_name, { carrier_tracking_ref: "05222012345678", carrier_tracking_url: "https://tracking.dpd.de/status/nl_BE/parcel/05222012345678" });
  if (kind === "invoice") return invoiceMail(o, o.odoo_name, sampleMove(o, "factuur"), true);
  if (kind === "payment") return paymentMail(o, sampleMove(o, "factuur"));
  if (kind === "refund") return refundMail(o, o.odoo_name, sampleMove(o, "creditnota"));
  if (kind === "reminder") return reminderMail(o);
  throw new Bad("kind");
}
function sampleDoc(kind: string, lang: string) {
  const o = sampleOrder(lang), l = mlang(lang), D = DL[l], c = custBlock(o, l), d = delivBlock(o, l);
  const rows = [...o.items.map((x: any) => ({ name: x.name, sub: x.options.join(" · ") || null, qty: String(x.qty), unit: num(x.unitEx, l), vat: "21%", net: num(x.lineEx, l) })),
    { name: `${D.ship} DPD Shipping`, sub: D.home, qty: "1", unit: num(o.totals.ship, l), vat: "21%", net: num(o.totals.ship, l) }];
  const base = o.totals.sub + o.totals.ship, today = dmy(new Date().toISOString());
  if (kind === "orderbevestiging") return orderDoc(o, o.odoo_name);
  if (kind === "leveringsbon") return { lang: l, buyer: "private", number: "WH/OUT/01234", ship_date: today, order: o.odoo_name, carrier: "DPD Shipping", tracking: "05222012345678", customer: c, delivery: d,
    lines: [{ name: o.items[0].name, sub: "5 m", serial: "EVCK-2611-0042", ordered: "1", delivered: "1" }, { name: "Draagtas", sub: null, serial: null, ordered: "1", delivered: "1" }], parcels: [D.parcel], remarks: [] };
  if (kind === "factuur") return { lang: l, buyer: "private", number: "F2026/00412", status: "paid", invoice_date: today, delivery_date: today, order: o.odoo_name, due_date: today, customer: c, delivery: d, lines: rows,
    vat_lines: [[fill(D.base, { r: "21" }), eur(base, l)], [fill(D.vat, { r: "21" }), eur(o.totals.vatAmount, l)]], total: eur(o.amount, l), amount_due: eur(0, l), reverse_charge: false, message: fill(D.inv_total, { a: eur(o.amount, l) }),
    payment: { date: today, method: `Bancontact ${D.via}`, reference: "tr_voorbeeld", ogm: "", iban: "BE27 7310 1235 7973", bic: "KREDBEBB", url: null, qr_svg: null } };
  if (kind === "creditnota") return { lang: l, buyer: "private", number: "CN2026/00031", date: today, invoice_ref: "F2026/00412", order: o.odoo_name, reason: D.reason, customer: c,
    lines: rows.map((r) => ({ ...r, net: "– " + r.net })), net: eur(-base, l), vat_lines: [[fill(D.vat, { r: "21" }), eur(-o.totals.vatAmount, l)]], total: eur(o.amount, l),
    message: fill(D.cn_msg, { i: "F2026/00412", a: eur(o.amount, l) }), refund_lines: [D.refund_to, `Bancontact ${D.via}`, D.refund_when] };
  if (kind === "betalingsbevestiging") return { lang: l, buyer: "private", number: "F2026/00412", date: today, customer_ref: null, order: o.odoo_name, customer: c, amount: eur(o.amount, l), received_at: today, method: D.via,
    allocations: [{ name: "F2026/00412", sub: o.odoo_name, date: today, amount: num(o.amount, l), paid: num(o.amount, l), open: num(0, l) }], refs: [`${o.odoo_name} · ${o.number}`, "F2026/00412"] };
  throw new Bad("kind");
}
async function samplePdf(kind: string, lang: string) {
  if (!PDF.key) throw new Error("pdf: EVCK_PDF_KEY not set");
  if (!DOCFILE[kind]) throw new Bad("kind");
  const r = await fetch(`${PDF.url}/api/render`, { method: "POST", signal: AbortSignal.timeout(60000), headers: { "x-api-key": PDF.key, "content-type": "application/json" },
    body: JSON.stringify({ template: "EVChargeking/document", data: { ...sampleDoc(kind, lang), kind }, save_to: `Documents/evchargeking/Voorbeelden/${DOCFILE[kind]}-${mlang(lang)}.pdf` }) });
  if (!r.ok) throw new Error(`pdf ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return new Uint8Array(await r.arrayBuffer());
}

// ---- Odoo follow-up: invoices, deliveries, credit notes, late payments (webshop orders only) ----
const EU_SET = new Set(["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK"]);
const firstLine = (s: unknown) => { const a = String(s || "").split("\n").map((x) => x.trim()).filter(Boolean); return { name: a[0] || "", sub: a.slice(1).join(" · ") || null }; };
async function moveDoc(o: any, m: any, kind: "factuur" | "creditnota") {
  const l = mlang(o.lang), D = DL[l];
  const lines = (await odoo("account.move.line", "read", [m.invoice_line_ids], { fields: ["name", "quantity", "price_unit", "price_subtotal", "tax_ids", "display_type"] })).filter((x: any) => !x.display_type || x.display_type === "product");
  const taxIds = [...new Set(lines.flatMap((x: any) => x.tax_ids))] as number[];
  const taxes = taxIds.length ? Object.fromEntries((await odoo("account.tax", "read", [taxIds], { fields: ["amount"] })).map((t: any) => [t.id, t.amount])) : {};
  const sign = kind === "creditnota" ? -1 : 1, by: Record<string, [number, number]> = {};
  const rows = lines.map((x: any) => { const r = x.tax_ids.length ? Number(taxes[x.tax_ids[0]] || 0) : 0; const k = String(r); by[k] = by[k] || [0, 0]; by[k][0] += x.price_subtotal; by[k][1] += x.price_subtotal * r / 100;
    const n = firstLine(x.name); return { name: n.name, sub: n.sub, qty: String(x.quantity).replace(".", l === "en" ? "." : ","), unit: num(x.price_unit, l), vat: rate(r, l) + "%", net: num(sign * x.price_subtotal, l) }; });
  const vat_lines = Object.entries(by).flatMap(([r, [b, t]]) => kind === "factuur" ? [[fill(D.base, { r: rate(Number(r), l) }), eur(b, l)], [fill(D.vat, { r: rate(Number(r), l) }), eur(t, l)]] : [[fill(D.vat, { r: rate(Number(r), l) }), eur(-t, l)]]);
  const q = o.totals || {}, reverse = !!(q.reverse || (q.vat && o.country !== "BE" && EU_SET.has(o.country) && Number(m.amount_tax) === 0));
  if (kind === "creditnota") return { lang: l, buyer: q.buyer, number: m.name, date: dmy(m.invoice_date), invoice_ref: m.reversed_entry_id ? m.reversed_entry_id[1].split(" ")[0] : null, order: m.invoice_origin || o.odoo_name,
    reason: (m.ref || "").replace(/^Reversal of:?\s*/i, "") || D.reason, customer: custBlock(o, l), lines: rows, net: eur(-m.amount_untaxed, l), vat_lines, total: eur(m.amount_total, l),
    message: fill(D.cn_msg, { i: m.reversed_entry_id ? m.reversed_entry_id[1].split(" ")[0] : "", a: eur(m.amount_total, l) }), refund_lines: [D.refund_to, `${PAYNAME[o.pay_method] || "Mollie"} ${D.via}`, D.refund_when] };
  const paid = m.payment_state === "paid" || m.payment_state === "in_payment";
  return { lang: l, buyer: q.buyer, number: m.name, status: paid ? "paid" : "open", invoice_date: dmy(m.invoice_date), delivery_date: dmy(m.invoice_date), order: m.invoice_origin || o.odoo_name,
    due_date: dmy(m.invoice_date_due), customer: custBlock(o, l), delivery: delivBlock(o, l), lines: rows, vat_lines, total: eur(m.amount_total, l), amount_due: eur(m.amount_residual, l),
    reverse_charge: reverse, message: fill(D.inv_total, { a: eur(m.amount_total, l) }),
    payment: { date: dmy(o.paid_at), method: `${PAYNAME[o.pay_method] || "Mollie"} ${D.via}`, reference: o.mollie_id || "", ogm: m.payment_reference || "", iban: "BE27 7310 1235 7973", bic: "KREDBEBB", url: null, qr_svg: null } };
}
async function pickingDoc(o: any, pk: any) {
  const l = mlang(o.lang), D = DL[l];
  const ml = await odoo("stock.move.line", "search_read", [[["picking_id", "=", pk.id]]], { fields: ["product_id", "lot_id", "quantity"] });
  const mv = await odoo("stock.move", "read", [pk.move_ids], { fields: ["product_id", "product_uom_qty", "quantity", "description_picking"] });
  const lines = mv.map((x: any) => { const lots = ml.filter((y: any) => y.product_id?.[0] === x.product_id?.[0] && y.lot_id).map((y: any) => y.lot_id[1]);
    const n = String(x.product_id?.[1] || "").replace(/^\[[^\]]*\]\s*/, ""); return { name: n, sub: null, serial: lots.join(", ") || null, ordered: String(x.product_uom_qty), delivered: String(x.quantity) }; });
  return { lang: l, buyer: o.totals?.buyer, number: pk.name, ship_date: dmy(pk.date_done), order: o.odoo_name, carrier: pk.carrier_id ? pk.carrier_id[1] : "DPD", tracking: pk.carrier_tracking_ref || "—",
    customer: custBlock(o, l), delivery: delivBlock(o, l), lines, parcels: [D.parcel], remarks: [] };
}
// ---- automatic invoice for webshop orders, after Erwin has shipped them ----
// Runs in the 15-minute document sync. Only for orders that came in through this webshop (evck_orders), paid with real money,
// confirmed in Odoo, completely delivered (Erwin validated the delivery), with no invoice at all yet (also no draft: then Erwin is on it),
// and only when the order total in Odoo equals what the customer paid. Anything else is left alone and logged once as invoice_hold.
// Steps: invoice from the order (Odoo's own "Create invoice" wizard, delivered quantities) -> post -> match with the Mollie payment
// that the shop booked at checkout -> customers on Peppol get it over Peppol from Odoo; everyone else gets the shop's invoice mail.
// Switch: private.evck_settings 'auto_invoice' = 'on' (anything else: off).
let autoOn = { v: false, at: 0 };
async function autoInvoiceOn() {
  if (Date.now() - autoOn.at > 60000) { const { data } = await db.rpc("evck_setting", { p_k: "auto_invoice" }); autoOn = { v: data === "on", at: Date.now() }; }
  return autoOn.v;
}
async function holdOnce(o: any, reason: string) {
  if ((o.events || []).some((e: any) => e.invoice_hold === reason)) return null;
  await addEvent(o.id, { invoice_hold: reason }); return null;
}
async function autoInvoice(o: any, so0: any) {
  if (o.test || !o.mollie_id || !(await autoInvoiceOn())) return null;
  const [so] = await odoo("sale.order", "read", [[o.odoo_id]], { fields: ["name", "state", "invoice_status", "invoice_ids", "delivery_status", "amount_total", "partner_invoice_id"] });
  if (!so || so.state !== "sale" || so.invoice_ids.length || so.invoice_status !== "to invoice") return null;
  if (so.delivery_status !== "full") return null;                                       // not (completely) shipped yet
  if (Math.abs(Number(so.amount_total) - Number(o.amount)) > 0.02) return holdOnce(o, `order total ${so.amount_total} differs from paid ${o.amount}`);
  // Odoo's own "Create invoice" (regular invoice, delivered quantities)
  const ctx = { context: { active_model: "sale.order", active_ids: [so.id], active_id: so.id } };
  const wiz = await odoo("sale.advance.payment.inv", "create", [{ advance_payment_method: "delivered", sale_order_ids: [[6, 0, [so.id]]] }], ctx);
  await odoo("sale.advance.payment.inv", "create_invoices", [[wiz]], ctx);
  const [after] = await odoo("sale.order", "read", [[so.id]], { fields: ["invoice_ids"] });
  const draft = (await odoo("account.move", "read", [after.invoice_ids], { fields: ["state", "move_type", "amount_total"] })).find((m: any) => m.move_type === "out_invoice" && m.state === "draft");
  if (!draft) throw new Error("odoo: no draft invoice created");
  if (Math.abs(Number(draft.amount_total) - Number(o.amount)) > 0.02) { await addEvent(o.id, { invoice_hold: `draft invoice ${draft.amount_total} differs from paid ${o.amount}; left as draft`, invoice_draft: draft.id }); return null; }
  await odoo("account.move", "action_post", [[draft.id]]);
  const [inv] = await odoo("account.move", "read", [[draft.id]], { fields: ["name", "peppol_move_state", "partner_id"] });
  await addEvent(o.id, { invoice: inv.name, invoice_id: draft.id, auto: true });
  // match with the Mollie payment booked at checkout (odooBookPayment)
  try {
    const payId = [...(o.events || [])].reverse().find((e: any) => e.odoo_payment)?.odoo_payment;
    if (payId) {
      const [pay] = await odoo("account.payment", "read", [[payId]], { fields: ["move_id"] });
      const lines = await odoo("account.move.line", "search_read", [[["move_id", "=", pay.move_id[0]], ["account_id.account_type", "=", "asset_receivable"], ["reconciled", "=", false]]], { fields: ["id"], limit: 1 });
      if (lines.length) await odoo("account.move", "js_assign_outstanding_line", [[draft.id], lines[0].id]);
    } else await addEvent(o.id, { invoice_note: "no shop payment found to match; matched by the bank reconciliation" });
  } catch (e) { await addEvent(o.id, { invoice_match_error: String((e as Error).message).slice(0, 300) }); }
  // Peppol (Belgian e-invoicing): when the customer can receive it, Odoo sends it; no e-mail from Odoo
  if (inv.peppol_move_state === "ready") {
    try {
      const sctx = { context: { active_model: "account.move", active_ids: [draft.id], active_id: draft.id } };
      // Peppol only: no e-mail from Odoo (so the customer never gets Odoo's PDF next to the Peppol invoice), no download
      const sw = await odoo("account.move.send", "create", [{ move_ids: [[6, 0, [draft.id]]], checkbox_send_peppol: true, checkbox_send_mail: false, checkbox_download: false, mail_partner_ids: [[6, 0, []]] }], sctx);
      // check what Odoo actually made of the wizard before sending; anything other than "Peppol only" is not sent (Erwin sends it by hand)
      const [chk] = await odoo("account.move.send", "read", [[sw]], { fields: ["checkbox_send_peppol", "checkbox_send_mail", "checkbox_download"], ...sctx });
      if (!chk?.checkbox_send_peppol || chk.checkbox_send_mail || chk.checkbox_download) throw new Error(`send wizard not Peppol-only: ${JSON.stringify(chk)}`);
      await odoo("account.move.send", "action_send_and_print", [[sw]], sctx);
      await addEvent(o.id, { peppol: draft.id, invoice: inv.name });
    } catch (e) { await addEvent(o.id, { peppol_error: String((e as Error).message).slice(0, 300) }); }
  }
  return inv.name;
}
async function docsSyncOrder(o: any) {
  const l = mlang(o.lang), T = MT[l], c = o.customer || {}, name = c.first || c.company || "", done: string[] = [];
  const [so] = await odoo("sale.order", "read", [[o.odoo_id]], { fields: ["name", "invoice_ids", "picking_ids", "state"] });
  if (!so) return done;
  if (MAIL_READY && Date.now() - new Date(o.paid_at).getTime() < 7 * 24 * 3600e3 && !(o.events || []).some((e: any) => e.mail === "confirmation" && e.mail_id)) {
    await sendConfirm(o); const { data: ev } = await db.from("evck_orders").select("events").eq("id", o.id).single();
    if ((ev?.events || []).some((e: any) => e.mail === "confirmation" && e.mail_id)) done.push("confirmation");
  }
  if (!o.odoo_name) { o.odoo_name = so.name; await db.from("evck_orders").update({ odoo_name: so.name }).eq("id", o.id); }
  // deliveries
  if (so.picking_ids.length) for (const pk of await odoo("stock.picking", "read", [so.picking_ids], { fields: ["name", "state", "picking_type_code", "date_done", "carrier_id", "carrier_tracking_ref", "carrier_tracking_url", "move_ids"] })) {
    if (pk.picking_type_code !== "outgoing" || pk.state !== "done") continue;
    if (await mailOnce(o, "shipped:" + pk.id, async () => {
      const { att, note } = await withDoc(o, "leveringsbon", await pickingDoc(o, pk));
      return { ...shippedMail(o, so.name, pk), att, note };                        // tracking link set by the Sendcloud module
    })) done.push("shipped:" + pk.name);
  }
  // automatic invoice once the goods have left (webshop orders only; see autoInvoice)
  try { const inv = await autoInvoice(o, so); if (inv) { done.push("invoiced:" + inv); so.invoice_ids = (await odoo("sale.order", "read", [[o.odoo_id]], { fields: ["invoice_ids"] }))[0].invoice_ids; } }
  catch (e) { const msg = String((e as Error).message).slice(0, 300); if (!(o.events || []).some((x: any) => x.invoice_error === msg)) await addEvent(o.id, { invoice_error: msg }); }
  // invoices and credit notes
  if (so.invoice_ids.length) for (const m of await odoo("account.move", "read", [so.invoice_ids], { fields: ["name", "move_type", "state", "invoice_date", "invoice_date_due", "invoice_origin", "amount_untaxed", "amount_tax", "amount_total", "amount_residual", "payment_state", "payment_reference", "invoice_line_ids", "reversed_entry_id", "ref", "peppol_move_state"] })) {
    if (m.state !== "posted") continue;
    // an invoice that goes (or went) out over Peppol gets no e-mail from the shop
    // (ready = the customer can receive Peppol, so it is sent that way, by the shop or by Erwin)
    const peppol = ["ready", "to_send", "processing", "done", "error"].includes(m.peppol_move_state) || (o.events || []).some((e: any) => e.peppol === m.id);
    if (m.move_type === "out_invoice" && !peppol) {
      if (await mailOnce(o, "invoice:" + m.id, async () => {
        const data = await moveDoc(o, m, "factuur"); const { att, note } = await withDoc(o, "factuur", data);
        const paid = data.status === "paid";
        return { ...invoiceMail(o, so.name, m, paid), att, note: { ...note, open: !paid } };
      })) done.push("invoice:" + m.name);
      // an open invoice that is paid later gets a payment confirmation (webshop orders are paid upfront, so this is rare)
      if (m.payment_state === "paid" && (o.events || []).some((e: any) => e.mail === "invoice:" + m.id && e.mail_id && e.open === true)) {
        if (await mailOnce(o, "payment:" + m.id, async () => {
          const data = { lang: l, buyer: o.totals?.buyer, number: m.name, date: dmy(new Date().toISOString()), customer_ref: null, order: so.name, customer: custBlock(o, l), amount: eur(m.amount_total, l), received_at: dmy(new Date().toISOString()), method: DL[l].via,
            allocations: [{ name: m.name, sub: so.name, date: dmy(m.invoice_date), amount: num(m.amount_total, l), paid: num(m.amount_total, l), open: num(0, l) }], refs: [`${so.name} · ${o.number}`, m.name] };
          const { att, note } = await withDoc(o, "betalingsbevestiging", data);
          return { ...paymentMail(o, m), att, note };
        })) done.push("payment:" + m.name);
      }
    }
    if (m.move_type === "out_refund") {
      if (await mailOnce(o, "refund:" + m.id, async () => {
        const data = await moveDoc(o, m, "creditnota"); const { att, note } = await withDoc(o, "creditnota", data);
        return { ...refundMail(o, so.name, m), att, note };
      })) done.push("refund:" + m.name);
    }
  }
  return done;
}
let MAIL_READY = false;          // set once the mail health check has delivered (no retry noise before that)
async function docsSync() {
  if (!ODOO.key) return { error: "odoo_not_configured" };
  MAIL_READY = MAIL_ON && (!!(FB.key && FB.domain) || await evckReady());
  const since = new Date(Date.now() - 90 * 24 * 3600e3).toISOString();
  const { data: rows } = await db.from("evck_orders").select("*").eq("status", "paid").eq("test", false).not("odoo_id", "is", null).gt("paid_at", since).order("paid_at", { ascending: false }).limit(200);
  const out: Record<string, string[]> = {}, errors: Record<string, string> = {};
  for (const o of rows || []) {
    try { const d = await docsSyncOrder(o); if (d.length) out[o.number] = d; }
    catch (e) { errors[o.number] = String((e as Error).message).slice(0, 200); }
  }
  return { checked: (rows || []).length, sent: out, errors, mail: MAIL_ON ? "mailgun" : "not_configured", pdf: PDF.key ? "on" : "no_key" };
}
// the unfinished order back as basket lines (catalogue option indexes), for the reminder link
async function resumeOf(token: string) {
  const { data: o } = await db.from("evck_orders").select("status,items,country,buyer,anonymised_at").eq("token", token).maybeSingle();
  if (!o || o.status === "paid" || o.anonymised_at) throw new Bad("not_found");
  const C = await cat();
  const items = (o.items || []).filter((x: any) => C.products[x.pid]).map((x: any) => ({ pid: Number(x.pid), qty: x.qty,
    sel: C.products[x.pid].a.map((vals, i) => Math.max(0, vals.findIndex((v) => norm(v.l) === norm(x.options?.[i])))) }));
  return { items, country: o.country, buyer: o.buyer };
}

// Reminder for an unfinished checkout: only with the opt-in ticked at checkout, once, 3 hours to 7 days after the attempt,
// never when the same e-mail has paid since. Unfinished orders older than 30 days lose their personal data (privacy statement).
const CRON_KEY = Deno.env.get("EVCK_CRON_KEY") || "";
// scheduled calls: header x-cron-key = EVCK_CRON_KEY, or the key the database scheduler holds (private.evck_settings 'cron_key')
let dbCron: { v: string | null; at: number } = { v: null, at: 0 };
async function cronOk(req: Request) {
  const k = req.headers.get("x-cron-key") || ""; if (!k) return false;
  if (CRON_KEY && k === CRON_KEY) return true;
  if (Date.now() - dbCron.at > 300000) { const { data } = await db.rpc("evck_cron_key"); dbCron = { v: typeof data === "string" ? data : null, at: Date.now() }; }
  return !!dbCron.v && k === dbCron.v;
}
async function reminderRun() {
  const now = Date.now(), h = 3600e3;
  const { data: rows } = await db.from("evck_orders").select("id,number,token,email,lang,created_at,status,items,customer").eq("reminder_optin", true).is("reminder_sent_at", null).is("reminder_unsub_at", null)
    .in("status", ["open", "pending", "canceled", "expired", "failed"]).lt("created_at", new Date(now - 3 * h).toISOString()).gt("created_at", new Date(now - 7 * 24 * h).toISOString());
  // one reminder per customer: only for the latest attempt of an e-mail address; older attempts of the same address are closed
  // without a mail, and nothing is sent when the customer has paid or started a newer order since
  const due: any[] = [], skip: string[] = [];
  for (const o of rows || []) {
    const { count } = await db.from("evck_orders").select("id", { count: "exact", head: true }).eq("email", o.email).gt("created_at", o.created_at);
    if (count) skip.push(o.id); else due.push(o);
  }
  for (const id of skip) { await db.from("evck_orders").update({ reminder_sent_at: new Date().toISOString() }).eq("id", id); await addEvent(id, { mail: "reminder", skipped: "newer_attempt" }); }
  let sent = 0;
  if (MAIL_ON) for (const o of due) {
    const { data: prev } = await db.from("evck_orders").select("events").eq("email", o.email).neq("id", o.id).gt("reminder_sent_at", new Date(now - 7 * 24 * h).toISOString());
    const had = (prev || []).some((x: any) => (x.events || []).some((e: any) => e.mail === "reminder" && e.mail_id));
    if (had) { await db.from("evck_orders").update({ reminder_sent_at: new Date().toISOString() }).eq("id", o.id); await addEvent(o.id, { mail: "reminder", skipped: "already_reminded" }); continue; }
    try { const r = await sendMail({ ...reminderMail(o), bcc: MG.bcc || undefined }); if (r.sent) { sent++; await db.from("evck_orders").update({ reminder_sent_at: new Date().toISOString() }).eq("id", o.id); await addEvent(o.id, { mail: "reminder", mail_id: r.id }); } }
    catch (e) { await addEvent(o.id, { mail_error: String((e as Error).message).slice(0, 300) }); }
  }
  const cut = new Date(now - 30 * 24 * h).toISOString();
  const { data: old } = await db.from("evck_orders").update({ customer: {}, email: "", anonymised_at: new Date().toISOString() }).neq("status", "paid").lt("created_at", cut).is("anonymised_at", null).select("id");
  return { due: due.map((o) => o.number), sent, mail: MAIL_ON ? "mailgun" : "not_configured", anonymised: (old || []).length };
}
async function unsubscribe(token: string) {
  await db.from("evck_orders").update({ reminder_unsub_at: new Date().toISOString() }).eq("token", token).is("reminder_unsub_at", null);
}

// Mail health: until noreply@evchargeking.com has delivered once, check every 10 minutes (scheduler job evck-mail-health)
// whether Mailgun's DNS records for the sending domain are public, and if so send one test e-mail to the team.
// The result is kept in private.evck_settings ('mail_ok_at' / 'mail_last'). GET / shows it as "mail_check".
const HEALTH_TO = (Deno.env.get("EVCK_HEALTH_TO") || "steve@belinus.com").split(",").map((x) => x.trim()).filter(Boolean);
async function dnsTxt(name: string): Promise<string[]> {
  try { const r = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=TXT`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json(); return (j.Answer || []).filter((a: any) => a.type === 16).map((a: any) => String(a.data).replace(/"\s*"/g, "").replace(/^"|"$/g, "")); } catch { return []; }
}
async function mailHealth(force = false) {
  const { data: okAt } = await db.rpc("evck_setting", { p_k: "mail_ok_at" });
  if (okAt && !force) return { ok: true, since: okAt };
  if (!MAIL_ON) return { ok: false, reason: "mail_not_configured" };
  const [spf, dkim] = await Promise.all([dnsTxt(MG.domain), dnsTxt("email._domainkey." + MG.domain)]);
  const dns = { spf: spf.some((t) => t.includes("include:mailgun.org")), dkim: dkim.some((t) => t.includes("p=")) };
  if (!(dns.spf && dns.dkim) && !force) { await db.rpc("evck_setting_set", { p_k: "mail_last", p_v: JSON.stringify({ at: new Date().toISOString(), dns }) }); return { ok: false, reason: "dns_not_visible", dns }; }
  const l: ML = "nl", T = MT.nl, when = new Date().toLocaleString("nl-BE", { timeZone: "Europe/Brussels" });
  const body = hello(l, "team") + p(h(`Dit is een automatische test van ${MG.from}. Als je dit leest, werken de automatische e-mails van de webshop (orderbevestiging, factuur, verzending, creditnota, herinnering).`)) + facts([["Domein", h(MG.domain)], ["Verstuurd", h(when)]]);
  try {
    const r = await sendMail({ to: HEALTH_TO.join(","), bcc: MG.bcc || undefined, subject: "EVChargeking: automatische e-mails werken", html: layout(l, "Test van noreply@evchargeking.com", body, T.why), text: mailText(l, "team", ["Automatische test: de e-mails van de webshop werken.", `Domein: ${MG.domain} · ${when}`]), tag: "health" }, true);
    if (r.sent) { await db.rpc("evck_setting_set", { p_k: "mail_ok_at", p_v: new Date().toISOString() }); await db.rpc("evck_setting_set", { p_k: "mail_last", p_v: JSON.stringify({ at: new Date().toISOString(), sent: r.id }) }); return { ok: true, sent: r.id, to: HEALTH_TO }; }
    return { ok: false, reason: r.reason };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 200);
    await db.rpc("evck_setting_set", { p_k: "mail_last", p_v: JSON.stringify({ at: new Date().toISOString(), dns, error: msg }) });
    return { ok: false, reason: "send_failed", error: msg, dns };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  const url = new URL(req.url), path = url.pathname.replace(/^.*\/evck-shop/, "") || "/";
  try {
    if (req.method === "GET" && path === "/") return json(req, { ok: true, service: "evck-shop", mail: MAIL_ON ? "mailgun" : "off", mail_check: MAIL_ON ? ((await evckReady()) ? "delivered" : "waiting") : "off", mail_from: MAIL_ON ? ((await evckReady()) || !FB.key ? MG.from : FB.from) : null, payments: MOLLIE ? (MOLLIE.startsWith("test_") ? "mollie-test" : ALLOW_LIVE ? (LIVE_TEST ? "mollie-live-test" : "mollie-live") : "mollie-live-refused") : "simulator", products: Object.keys((await cat()).products).length });
    if (req.method === "GET" && path === "/unsubscribe") {
      await unsubscribe(str(url.searchParams.get("o"), 60));
      return new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>EVChargeking</title><body style='font-family:Arial,sans-serif;background:#000;color:#fff;display:grid;place-items:center;min-height:90vh;text-align:center'><div><p style='letter-spacing:.2em;color:#8f95ff'>EVCHARGEKING</p><h1 style='font-weight:400'>Afgemeld &middot; D\u00e9sinscrit &middot; Unsubscribed</h1><p>Je krijgt geen herinnering meer. &middot; Vous ne recevrez plus de rappel. &middot; You will not get any more reminders.</p></div>", { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (req.method === "POST" && path === "/reminders/run") {
      if (!(await cronOk(req))) return json(req, { error: "not_found" }, 404);
      return json(req, await reminderRun());
    }
    if (req.method === "POST" && path === "/health/mail") {
      if (!(await cronOk(req))) return json(req, { error: "not_found" }, 404);
      const b = await req.json().catch(() => ({}));
      return json(req, await mailHealth(b.force === true));
    }
    // samples for the admin portal: {kind, lang} -> e-mail HTML or PDF (header x-cron-key)
    if (req.method === "POST" && (path === "/mail-sample" || path === "/pdf-sample")) {
      if (!(await cronOk(req))) return json(req, { error: "not_found" }, 404);
      const b = await req.json().catch(() => ({})); const lang = ["nl", "fr", "en"].includes(b.lang) ? b.lang : "nl";
      if (path === "/pdf-sample") return new Response(await samplePdf(str(b.kind, 30), lang), { headers: { ...cors(req), "content-type": "application/pdf" } });
      const m = sampleMail(str(b.kind, 30), lang);
      return json(req, { subject: m.subject, html: m.html, text: m.text, tag: m.tag, from: MG.from, reply_to: REPLY_TO });
    }
    if (req.method === "POST" && path === "/docs/sync") {
      if (!(await cronOk(req))) return json(req, { error: "not_found" }, 404);
      return json(req, await docsSync());
    }
    if (req.method === "GET" && path === "/methods") return json(req, { methods: await activeMethods(str(url.searchParams.get("country"), 2).toUpperCase()) });
    if (req.method === "GET" && path === "/resume") return json(req, await resumeOf(str(url.searchParams.get("o"), 60)));
    // e-mail previews and test sends, for the team only (header x-cron-key): {token, kind:"confirmation"|"reminder", to?}
    if (req.method === "POST" && (path === "/mail-preview" || path === "/mail-test")) {
      if (!(await cronOk(req))) return json(req, { error: "not_found" }, 404);
      const b = await req.json().catch(() => ({}));
      const { data: o } = await db.from("evck_orders").select("*").eq("token", str(b.token, 60)).maybeSingle();
      if (!o) throw new Bad("not_found");
      if (b.kind === "order-pdf") { const d = await renderDoc("orderbevestiging", orderDoc(o, o.odoo_name || "")); return new Response(d.bytes, { headers: { ...cors(req), "content-type": "application/pdf" } }); }
      const m = reminderMail(o);
      if (path === "/mail-preview") return new Response(m.html, { headers: { ...cors(req), "content-type": "text/html; charset=utf-8" } });
      const to = str(b.to, 160); if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(to)) throw new Bad("email");
      return json(req, await sendMail({ ...m, to, subject: "[TEST] " + m.subject }));
    }
    if (req.method === "GET" && path === "/status") return json(req, await statusOf(str(url.searchParams.get("o"), 60)));
    if (req.method === "POST" && path === "/mollie-webhook") {
      const id = str(new URLSearchParams(await req.text()).get("id"), 40);
      const { data: o } = await db.from("evck_orders").select("*").eq("mollie_id", id).maybeSingle();
      if (o) await syncMollie(o);
      return new Response("ok", { status: 200 });   // always 200, so Mollie cannot probe which ids exist
    }
    if (req.method !== "POST") return json(req, { error: "not_found" }, 404);
    const b = await req.json().catch(() => ({}));
    if (path === "/quote") return json(req, await quote(b));
    if (path === "/vat-check") {
      const country = str(b.country, 2).toUpperCase(), vat = str(b.vat, 20).replace(/[\s.\-]/g, "").toUpperCase();
      if (!vatFormat(country, vat)) return json(req, { valid: false, reason: "format" });
      return json(req, { valid: await viesValid(country, vat) });
    }
    if (path === "/order") return json(req, await createOrder(req, b));
    if (path === "/odoo-preview" || path === "/odoo-retry") {
      const { data: o } = await db.from("evck_orders").select("*").eq("token", str(b.token, 60)).maybeSingle();
      if (!o) throw new Bad("not_found");
      if (path === "/odoo-preview") return json(req, await odooPlan(o));
      if (o.status !== "paid") throw new Bad("not_paid");
      if (o.odoo_id && b.payment === true) return json(req, await odooPayRetry(o));
      return json(req, { odoo_id: await odooOrder(o) });
    }
    if (path === "/simulate") {
      const { data: o } = await db.from("evck_orders").select("*").eq("token", str(b.token, 60)).maybeSingle();
      if (!o) throw new Bad("not_found");
      if (o.provider !== "simulator") throw new Bad("not_simulated");
      const result = ["paid", "failed", "canceled", "expired"].includes(b.result) ? b.result : "failed";
      await setStatus(o, result, { pay_method: "simulator" });
      return json(req, { number: o.number, status: o.status === "paid" ? "paid" : result });
    }
    return json(req, { error: "not_found" }, 404);
  } catch (e) {
    if (e instanceof Bad) return json(req, { error: e.code, detail: e.message !== e.code ? e.message : undefined }, e.code === "not_found" ? 404 : 400);
    console.error(e); return json(req, { error: "server" }, 500);
  }
});
