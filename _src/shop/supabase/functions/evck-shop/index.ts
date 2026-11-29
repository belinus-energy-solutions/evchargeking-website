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
//   EVCK_CRON_KEY     key for the scheduled /reminders/run call. MAILGUN_API_KEY  e-mail (not yet active).
//   POST /odoo-preview {token}  what would be created in Odoo (writes nothing) · POST /odoo-retry {token}  retry a failed hand-over
// Not done here yet: e-mails (Mailgun), portal account. Hooks are marked TODO in onPaid().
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
const PAYMAP: Record<string, string> = { card: "creditcard", bancontact: "bancontact", ideal: "ideal", paypal: "paypal", applepay: "applepay", klarna: "klarna", transfer: "banktransfer", eps: "eps", twint: "twint", blik: "blik", p24: "przelewy24", trustly: "trustly", satispay: "satispay", mobilepay: "mobilepay" };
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
  // TODO: confirmation e-mail through Mailgun, customer account in the service portal.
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
    contact: company ? { name: person, type: "contact", email: o.email, phone: c.phone || false } : null,
    shipping: { ...ship, type: "delivery", email: o.email, phone: c.phone || false, country_id: country },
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
  const found = await odoo("res.partner", "search_read", [[["email", "=ilike", o.email], ["parent_id", "=", false], ["type", "=", "contact"]]], { fields: ["id", "street", "zip", "city", "country_id", "vat"], limit: 1, order: "id desc" });
  let partner: number, invoice: number;
  if (found.length) {
    partner = found[0].id;
    const same = norm(found[0].street) === norm(P.partner.street) && norm(found[0].zip) === norm(P.partner.zip) && found[0].country_id?.[0] === P.country && (!P.partner.vat || norm(found[0].vat) === norm(P.partner.vat));
    invoice = same ? partner : await odoo("res.partner", "create", [{ ...P.partner, type: "invoice", parent_id: partner, is_company: false, name: P.partner.name }]);
  } else { partner = await odoo("res.partner", "create", [P.partner]); invoice = partner; }
  if (P.contact && !found.length) await odoo("res.partner", "create", [{ ...P.contact, parent_id: partner }]);
  const shipping = await odoo("res.partner", "create", [{ ...P.shipping, parent_id: partner }]);
  const vals: Record<string, unknown> = {
    partner_id: partner, partner_invoice_id: invoice, partner_shipping_id: shipping, team_id: TEAM_WEBSITE, client_order_ref: P.ref,
    carrier_id: P.carrier.id, payment_term_id: 1,
    order_line: [
      ...P.lines.map((l) => [0, 0, { product_id: l.product_id, product_uom_qty: l.qty, price_unit: l.price_unit, ...(l.noVariant.length ? { product_no_variant_attribute_value_ids: [[6, 0, l.noVariant]] } : {}) }]),
      [0, 0, { product_id: P.carrier.product_id, name: P.carrier.name, product_uom_qty: 1, price_unit: P.carrier.price_unit, is_delivery: true }],
    ],
  };
  if (P.point) vals.access_point_address = P.point;
  const so = await odoo("sale.order", "create", [vals], { context: { lang: P.lang } });
  await db.from("evck_orders").update({ odoo_id: so }).eq("id", o.id);
  const [rec] = await odoo("sale.order", "read", [[so]], { fields: ["name", "amount_total"] });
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
// A payment.transaction in state "done" on the Odoo Mollie provider, linked to the order. Odoo's own scheduled post-processing
// then books the payment on the provider's journal (Mollie journal) and shows the order as paid, exactly like the old webshop.
// skipPost = true (live test): the transaction is shown on the quotation, but Odoo books nothing and confirms nothing.
async function odooPaidTx(o: any, so: number, partner: number, P: any, skipPost: boolean) {
  const [prov] = await odoo("payment.provider", "search_read", [[["code", "=", "mollie"], ["company_id", "=", 1]]], { fields: ["id", "state", "payment_method_ids"], limit: 1 });
  if (!prov) throw new Error("odoo: no Mollie payment provider");
  const code = OMETHOD[String(P.payment.method || "")] || "card";
  let [pm] = await odoo("payment.method", "search_read", [[["code", "=", code]]], { fields: ["id"], limit: 1, context: { active_test: false } });
  if (!pm && prov.payment_method_ids?.length) pm = { id: prov.payment_method_ids[0] };
  if (!pm) throw new Error("odoo: no payment method " + code);
  const [eur] = await odoo("res.currency", "search_read", [[["name", "=", "EUR"]]], { fields: ["id"], limit: 1 });
  const exists = await odoo("payment.transaction", "search_read", [[["provider_reference", "=", P.payment.mollie_id], ["provider_id", "=", prov.id]]], { fields: ["id"], limit: 1 });
  if (exists.length) return exists[0].id;
  return await odoo("payment.transaction", "create", [{
    provider_id: prov.id, payment_method_id: pm.id, reference: o.number, provider_reference: P.payment.mollie_id,
    amount: P.payment.amount, currency_id: eur.id, partner_id: partner, operation: "online_redirect",
    sale_order_ids: [[6, 0, [so]]], state: "done", is_post_processed: skipPost,
  }]);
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

// Reminder for an unfinished checkout: only with the opt-in ticked at checkout, once, 3 hours to 7 days after the attempt,
// never when the same e-mail has paid since. Unfinished orders older than 30 days lose their personal data (privacy statement).
const CRON_KEY = Deno.env.get("EVCK_CRON_KEY") || "", MAILGUN = Deno.env.get("MAILGUN_API_KEY") || "";
async function reminderRun() {
  const now = Date.now(), h = 3600e3;
  const { data: rows } = await db.from("evck_orders").select("id,number,token,email,lang,created_at,status,items,customer").eq("reminder_optin", true).is("reminder_sent_at", null).is("reminder_unsub_at", null)
    .in("status", ["open", "pending", "canceled", "expired", "failed"]).lt("created_at", new Date(now - 3 * h).toISOString()).gt("created_at", new Date(now - 7 * 24 * h).toISOString());
  const due: any[] = [];
  for (const o of rows || []) {
    const { count } = await db.from("evck_orders").select("id", { count: "exact", head: true }).eq("email", o.email).eq("status", "paid").gt("created_at", o.created_at);
    if (!count) due.push(o);
  }
  let sent = 0;
  if (MAILGUN) { /* sending is switched on together with the Mailgun templates (noreply@evchargeking.com) */ }
  const cut = new Date(now - 30 * 24 * h).toISOString();
  const { data: old } = await db.from("evck_orders").update({ customer: {}, email: "", anonymised_at: new Date().toISOString() }).neq("status", "paid").lt("created_at", cut).is("anonymised_at", null).select("id");
  return { due: due.map((o) => o.number), sent, mail: MAILGUN ? "mailgun" : "not_configured", anonymised: (old || []).length };
}
async function unsubscribe(token: string) {
  await db.from("evck_orders").update({ reminder_unsub_at: new Date().toISOString() }).eq("token", token).is("reminder_unsub_at", null);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  const url = new URL(req.url), path = url.pathname.replace(/^.*\/evck-shop/, "") || "/";
  try {
    if (req.method === "GET" && path === "/") return json(req, { ok: true, service: "evck-shop", payments: MOLLIE ? (MOLLIE.startsWith("test_") ? "mollie-test" : ALLOW_LIVE ? "mollie-live" : "mollie-live-refused") : "simulator", products: Object.keys((await cat()).products).length });
    if (req.method === "GET" && path === "/unsubscribe") {
      await unsubscribe(str(url.searchParams.get("o"), 60));
      return new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>EVChargeking</title><body style='font-family:Arial,sans-serif;background:#000;color:#fff;display:grid;place-items:center;min-height:90vh;text-align:center'><div><p style='letter-spacing:.2em;color:#8f95ff'>EVCHARGEKING</p><h1 style='font-weight:400'>Afgemeld &middot; D\u00e9sinscrit &middot; Unsubscribed</h1><p>Je krijgt geen herinnering meer. &middot; Vous ne recevrez plus de rappel. &middot; You will not get any more reminders.</p></div>", { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (req.method === "POST" && path === "/reminders/run") {
      if (!CRON_KEY || req.headers.get("x-cron-key") !== CRON_KEY) return json(req, { error: "not_found" }, 404);
      return json(req, await reminderRun());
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
