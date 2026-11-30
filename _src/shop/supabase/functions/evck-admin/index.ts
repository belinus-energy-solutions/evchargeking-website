// evck-admin — EVChargeking admin portal API (evchargeking.com/admin/) and the anonymous visit counter.
//   POST /track            (public)  { path, lang, ref, utm_source, utm_medium, utm_campaign } -> counts one page view
//   POST /login            { password }                       -> { token } valid 12 hours
//   POST /stats            (Bearer token) { days }            -> visitors, page views, orders per day, top pages, sources, latest orders
//   POST /products         (Bearer token) { days }            -> most sold products (Odoo order lines of webshop orders)
//   POST /system           (Bearer token)                     -> system monitor: DNS, site, shop, Mollie, Odoo, e-mail, PDF, scheduled jobs, errors, settings
//   POST /messages         (Bearer token) { days }            -> automated e-mails sent by the shop, with status
//   POST /transactions     (Bearer token) { days }            -> Mollie payments with status, linked to shop and Odoo orders
//   POST /template         (Bearer token) { type: mail|pdf, kind, lang } -> live preview of an e-mail or PDF document
// Secret: EVCK_ADMIN_PASSWORD (set by Steve in Supabase > Edge Functions > Secrets). Odoo: ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY.
// Visit counter: no cookies, no IP address stored. Each visit gets a one-way code made from day + IP + browser, which changes every day
// (counts unique visitors per day without being able to trace anyone). Deploy with verify_jwt = false.
import { createClient } from "npm:@supabase/supabase-js@2";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const ORIGINS = ["https://evchargeking.com", "https://www.evchargeking.com", "https://evchargeking-website.b-cdn.net", "http://127.0.0.1:8766", "http://localhost:8766"];
const enc = new TextEncoder();
const PASS = () => Deno.env.get("EVCK_ADMIN_PASSWORD") || "";
const SIGN = () => PASS() + "|" + (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
const b64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(msg: string) { const k = await crypto.subtle.importKey("raw", enc.encode(SIGN()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(msg))); }
async function visitHash(msg: string) { const k = await crypto.subtle.importKey("raw", enc.encode("visit|" + (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(msg))).slice(0, 16); }
function same(a: string, b: string) { const x = enc.encode(a), y = enc.encode(b); let d = x.length ^ y.length; for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0); return d === 0; }
async function makeToken(h = 12) { const exp = Math.floor(Date.now() / 1000) + h * 3600; return `${exp}.${await hmac("evck-admin." + exp)}`; }
async function tokenOk(req: Request) {
  if (!PASS()) return false;
  const [exp, sig] = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return same(sig, await hmac("evck-admin." + exp));
}
const cors = (req: Request) => { const o = req.headers.get("origin") || ""; return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Vary": "Origin", "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" }; };
const json = (req: Request, o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors(req), "content-type": "application/json", "cache-control": "no-store" } });
const s = (v: unknown, n = 80) => (v == null || v === "" ? null : String(v).slice(0, n));

// ---- Odoo (read only)
const O = { url: (Deno.env.get("ODOO_URL") || "").replace(/\/+$/, ""), db: Deno.env.get("ODOO_DB") || "", user: Deno.env.get("ODOO_USER") || "", key: Deno.env.get("ODOO_API_KEY") || "" };
let uid = 0;
async function rpc(service: string, method: string, args: unknown[]) {
  const r = await fetch(O.url + "/jsonrpc", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20000), body: JSON.stringify({ jsonrpc: "2.0", method: "call", id: 1, params: { service, method, args } }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.data?.message || j.error.message); return j.result;
}
async function odoo(model: string, method: string, args: unknown[], kw: Record<string, unknown> = {}) {
  if (!uid) uid = await rpc("common", "authenticate", [O.db, O.user, O.key, {}]);
  return rpc("object", "execute_kw", [O.db, uid, O.key, model, method, args, kw]);
}

const dayOf = (d: string | Date) => new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Brussels" });   // YYYY-MM-DD, Brussels time

async function track(req: Request) {
  const b = await req.json().catch(() => ({}));
  const ua = req.headers.get("user-agent") || "";
  if (/bot|crawl|spider|slurp|preview|headless|lighthouse|facebookexternalhit|bingpreview|monitor/i.test(ua)) return json(req, { ok: true });
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  const o = req.headers.get("origin") || ""; const host = ORIGINS.includes(o) ? new URL(o).host : null;
  if (!host) return json(req, { ok: true });
  let ref: string | null = null; try { const r = new URL(String(b.ref || "")); ref = r.host.replace(/^www\./, ""); if (ref === host.replace(/^www\./, "")) ref = null; } catch { /* none */ }
  const day = dayOf(new Date());
  await db.from("evck_visits").insert({ host, path: s(b.path, 160), lang: s(b.lang, 5), ref_host: s(ref), utm_source: s(b.utm_source), utm_medium: s(b.utm_medium), utm_campaign: s(b.utm_campaign),
    day_hash: ip ? await visitHash(`${day}|${ip}|${ua}`) : null });
  return json(req, { ok: true });
}

async function login(req: Request) {
  if (!PASS()) return json(req, { error: "not_configured" }, 503);
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  const { count } = await db.from("evck_admin_events").select("id", { count: "exact", head: true }).eq("kind", "login_failed").gte("at", new Date(Date.now() - 15 * 60e3).toISOString()).contains("detail", { ip });
  if ((count || 0) >= 8) return json(req, { error: "too_many" }, 429);
  const b = await req.json().catch(() => ({}));
  if (!same(String(b.password || ""), PASS())) {
    await db.from("evck_admin_events").insert({ kind: "login_failed", detail: { ip } });
    await new Promise((r) => setTimeout(r, 700));
    return json(req, { error: "wrong_password" }, 401);
  }
  await db.from("evck_admin_events").insert({ kind: "login", detail: { ip } });
  return json(req, { token: await makeToken() });
}

async function stats(req: Request) {
  const b = await req.json().catch(() => ({}));
  const days = Math.max(7, Math.min(365, Number(b.days) || 30));
  const since = new Date(Date.now() - days * 864e5); since.setHours(0, 0, 0, 0);
  const sinceIso = since.toISOString();
  const axis: string[] = []; for (let d = new Date(since); d <= new Date(); d = new Date(d.getTime() + 864e5)) { const k = dayOf(d); if (!axis.includes(k)) axis.push(k); }
  if (!axis.includes(dayOf(new Date()))) axis.push(dayOf(new Date()));
  // visits (paged, the API returns at most 1000 rows per call)
  const visits: any[] = [];
  for (let from = 0; from < 200000; from += 1000) {
    const { data } = await db.from("evck_visits").select("at,host,path,lang,ref_host,utm_source,utm_campaign,day_hash").gte("at", sinceIso).order("id").range(from, from + 999);
    if (!data?.length) break; visits.push(...data); if (data.length < 1000) break;
  }
  const live = (h: string) => /(^|\.)evchargeking\.com$/.test(h || "");
  const per: Record<string, { pv: number; u: Set<string>; pvp: number }> = Object.fromEntries(axis.map((d) => [d, { pv: 0, u: new Set(), pvp: 0 }]));
  const pages: Record<string, number> = {}, refs: Record<string, number> = {}, langs: Record<string, number> = {}, camps: Record<string, number> = {};
  const allU = new Set<string>();
  for (const v of visits) {
    const d = per[dayOf(v.at)]; if (!d) continue;
    if (!live(v.host)) { d.pvp++; continue; }                                    // preview traffic is counted apart
    d.pv++; if (v.day_hash) { d.u.add(v.day_hash); allU.add(dayOf(v.at) + v.day_hash); }
    const p = String(v.path || "/").replace(/\?.*$/, ""); pages[p] = (pages[p] || 0) + 1;
    const r = v.utm_source || v.ref_host || "(direct)"; refs[r] = (refs[r] || 0) + 1;
    if (v.lang) langs[v.lang] = (langs[v.lang] || 0) + 1;
    if (v.utm_campaign) camps[v.utm_campaign] = (camps[v.utm_campaign] || 0) + 1;
  }
  const top = (o: Record<string, number>, n = 12) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  // orders: Odoo sales orders of the webshop team (old Odoo webshop and the new shop both land there)
  let orders: any[] = [], odooError: string | null = null;
  try {
    orders = await odoo("sale.order", "search_read", [[["team_id", "=", 2], ["state", "in", ["sale", "done"]], ["date_order", ">=", sinceIso.slice(0, 19).replace("T", " ")]]],
      { fields: ["name", "date_order", "amount_untaxed", "amount_total", "partner_id", "client_order_ref", "invoice_status", "amount_paid"], order: "date_order desc", limit: 5000 });
  } catch (e) { odooError = String((e as Error).message).slice(0, 200); }
  const oPer: Record<string, { n: number; ex: number; inc: number }> = Object.fromEntries(axis.map((d) => [d, { n: 0, ex: 0, inc: 0 }]));
  for (const o of orders) { const d = oPer[dayOf(o.date_order.replace(" ", "T") + "Z")]; if (d) { d.n++; d.ex += o.amount_untaxed; d.inc += o.amount_total; } }
  // new shop checkouts (paid vs started), from our own order table
  const { data: shop } = await db.from("evck_orders").select("number,status,test,amount,created_at,paid_at,country,odoo_name,pay_method").gte("created_at", sinceIso).order("created_at", { ascending: false }).limit(5000);
  const cPer: Record<string, { started: number; paid: number }> = Object.fromEntries(axis.map((d) => [d, { started: 0, paid: 0 }]));
  for (const o of shop || []) { if (o.test) continue; const d = cPer[dayOf(o.created_at)]; if (d) { d.started++; if (o.status === "paid") d.paid++; } }
  const series = axis.map((d) => ({ day: d, visitors: per[d].u.size, pageviews: per[d].pv, preview_pageviews: per[d].pvp, orders: oPer[d].n, revenue_ex: Math.round(oPer[d].ex * 100) / 100, revenue_inc: Math.round(oPer[d].inc * 100) / 100, checkouts: cPer[d].started, checkouts_paid: cPer[d].paid }));
  const sum = (k: string) => series.reduce((a, x: any) => a + x[k], 0);
  let status: any = null; try { status = await (await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/evck-shop/`, { signal: AbortSignal.timeout(8000) })).json(); } catch { /* ignore */ }
  return json(req, {
    days, series, totals: { visitors: allU.size, pageviews: sum("pageviews"), orders: sum("orders"), revenue_ex: Math.round(sum("revenue_ex") * 100) / 100, revenue_inc: Math.round(sum("revenue_inc") * 100) / 100, checkouts: sum("checkouts"), checkouts_paid: sum("checkouts_paid"), preview_pageviews: sum("preview_pageviews") },
    top_pages: top(pages), sources: top(refs), languages: top(langs, 8), campaigns: top(camps, 8),
    latest_orders: orders.slice(0, 25).map((o) => ({ name: o.name, date: o.date_order, customer: o.partner_id?.[1] || "", ref: o.client_order_ref || "", total: o.amount_total, paid: o.amount_paid, invoice: o.invoice_status })),
    shop_orders: (shop || []).filter((o) => !o.test).slice(0, 25), odoo_error: odooError, status, tracking_since: visits.length ? visits[0].at : null,
  });
}

// ---- most sold products (Odoo order lines of confirmed webshop orders, delivery lines left out)
async function products(req: Request) {
  const b = await req.json().catch(() => ({}));
  const days = Math.max(7, Math.min(365, Number(b.days) || 30));
  const since = new Date(Date.now() - days * 864e5); since.setHours(0, 0, 0, 0);
  const lines = await odoo("sale.order.line", "search_read", [[["order_id.team_id", "=", 2], ["order_id.state", "in", ["sale", "done"]], ["order_id.date_order", ">=", since.toISOString().slice(0, 19).replace("T", " ")], ["is_delivery", "=", false], ["display_type", "=", false], ["product_id", "!=", false]]],
    { fields: ["order_id", "product_template_id", "product_id", "product_uom_qty", "price_subtotal", "price_total"], limit: 20000, context: { lang: "nl_NL" } });
  const by: Record<string, { id: number; name: string; qty: number; ex: number; inc: number; orders: Set<number>; variants: Record<string, number> }> = {};
  for (const l of lines) {
    const t = l.product_template_id || l.product_id; const k = String(t[0]);
    const r = by[k] ||= { id: t[0], name: t[1], qty: 0, ex: 0, inc: 0, orders: new Set(), variants: {} };
    r.qty += l.product_uom_qty; r.ex += l.price_subtotal; r.inc += l.price_total; r.orders.add(l.order_id[0]);
    const v = String(l.product_id[1]).replace(/^\[[^\]]*\]\s*/, ""); const m = v.match(/\(([^)]*)\)\s*$/); const vk = m ? m[1] : "";
    if (vk) r.variants[vk] = (r.variants[vk] || 0) + l.product_uom_qty;
  }
  const rows = Object.values(by).map((r) => ({ id: r.id, name: r.name, qty: r.qty, orders: r.orders.size, revenue_ex: Math.round(r.ex * 100) / 100, revenue_inc: Math.round(r.inc * 100) / 100,
    variants: Object.entries(r.variants).sort((a, b) => b[1] - a[1]).slice(0, 4) })).sort((a, b) => b.revenue_ex - a.revenue_ex);
  return json(req, { days, products: rows, lines: lines.length });
}

// ---- automated messages: every e-mail the shop sent (or tried to), from the order logs
async function messages(req: Request) {
  const b = await req.json().catch(() => ({}));
  const days = Math.max(7, Math.min(365, Number(b.days) || 30));
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const { data } = await db.from("evck_orders").select("number,odoo_name,email,lang,test,events,created_at").gte("created_at", new Date(Date.now() - (days + 120) * 864e5).toISOString()).order("created_at", { ascending: false }).limit(3000);
  const out: any[] = [];
  for (const o of data || []) for (const e of o.events || []) {
    if (!e.mail || e.at < since) continue;
    out.push({ at: e.at, order: o.number, odoo: o.odoo_name, to: o.email ? o.email.replace(/^(.{2}).*(@.*)$/, "$1***$2") : "", lang: o.lang, test: o.test, kind: String(e.mail).split(":")[0],
      status: e.mail_id ? "sent" : e.mail_error ? "error" : e.skipped ? "skipped" : "?", via: e.via || null, doc: e.doc || null, error: e.mail_error || e.doc_error || null });
  }
  let health: any = null; try { const { data: l } = await db.rpc("evck_setting", { p_k: "mail_last" }); health = l ? JSON.parse(l) : null; } catch { /* */ }
  out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return json(req, { days, messages: out.slice(0, 1000), health });
}

// ---- transactions: Mollie payments with status, linked to the shop order and the Odoo order
async function transactions(req: Request) {
  const b = await req.json().catch(() => ({}));
  const days = Math.max(7, Math.min(365, Number(b.days) || 30));
  const since = Date.now() - days * 864e5, MOL = Deno.env.get("MOLLIE_API_KEY") || "";
  if (!MOL) return json(req, { error: "no_mollie_key" }, 503);
  const list: any[] = []; let url: string | null = "https://api.mollie.com/v2/payments?limit=250";
  for (let i = 0; i < 8 && url; i++) {
    const r = await fetch(url, { headers: { authorization: `Bearer ${MOL}` }, signal: AbortSignal.timeout(15000) }); const j = await r.json();
    if (!r.ok) return json(req, { error: "mollie", detail: j.detail || r.status }, 502);
    const ps = j._embedded?.payments || []; list.push(...ps);
    if (!ps.length || new Date(ps[ps.length - 1].createdAt).getTime() < since) break;
    url = j._links?.next?.href || null;
  }
  const rows = list.filter((p) => new Date(p.createdAt).getTime() >= since);
  const ids = rows.map((p) => p.id);
  const { data: shop } = ids.length ? await db.from("evck_orders").select("number,odoo_name,mollie_id,status,test").in("mollie_id", ids) : { data: [] };
  const byId = Object.fromEntries((shop || []).map((o: any) => [o.mollie_id, o]));
  const tx = rows.map((p) => { const o = byId[p.id]; const so = (String(p.description || "").match(/S\d{5}/) || [])[0] || o?.odoo_name || null;
    return { id: p.id, created: p.createdAt, paid: p.paidAt || null, status: p.status, method: p.method, amount: Number(p.amount?.value || 0), refunded: Number(p.amountRefunded?.value || 0),
      description: p.description, source: o ? "nieuwe webshop" : "Odoo", order: o?.number || null, odoo: so, mode: p.mode }; });
  const sum = (f: (x: any) => boolean) => tx.filter(f).reduce((a, x) => a + x.amount, 0);
  return json(req, { days, count: tx.length, paid_total: Math.round(sum((x) => x.status === "paid") * 100) / 100, refunded_total: Math.round(tx.reduce((a, x) => a + x.refunded, 0) * 100) / 100, transactions: tx });
}

// ---- templates: live previews built by the shop service from a made-up order (the shop renders, nothing is sent)
async function template(req: Request) {
  const b = await req.json().catch(() => ({}));
  const { data: key } = await db.rpc("evck_cron_key");
  const path = b.type === "pdf" ? "/pdf-sample" : "/mail-sample";
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/evck-shop${path}`, { method: "POST", signal: AbortSignal.timeout(70000), headers: { "content-type": "application/json", "x-cron-key": String(key || "") }, body: JSON.stringify({ kind: b.kind, lang: b.lang }) });
  if (!r.ok) return json(req, { error: "render", detail: (await r.text()).slice(0, 200) }, 502);
  if (b.type === "pdf") return new Response(await r.arrayBuffer(), { headers: { ...cors(req), "content-type": "application/pdf", "cache-control": "no-store" } });
  return json(req, await r.json());
}

// ---- system monitor: every part the webshop depends on, checked live
async function timed(name: string, f: () => Promise<{ ok: boolean | "warn"; detail: string; info?: unknown }>) {
  const t = Date.now();
  try { const r = await f(); return { name, ...r, ms: Date.now() - t }; }
  catch (e) { return { name, ok: false, detail: String((e as Error).message).slice(0, 180), ms: Date.now() - t }; }
}
const get = (u: string, init: RequestInit = {}) => fetch(u, { redirect: "manual", signal: AbortSignal.timeout(10000), ...init });
async function system(req: Request) {
  const SB = Deno.env.get("SUPABASE_URL"), MOL = Deno.env.get("MOLLIE_API_KEY") || "";
  const setting = async (k: string) => (await db.rpc("evck_setting", { p_k: k })).data;
  const checks = await Promise.all([
    timed("dns", async () => {
      const j = await (await get("https://dns.google/resolve?name=evchargeking.com&type=NS")).json();
      const ns = (j.Answer || []).map((a: any) => String(a.data).replace(/\.$/, ""));
      const bunny = ns.some((n: string) => /bunny\.net$/.test(n));
      return { ok: bunny ? true : "warn", detail: bunny ? "DNS bij Bunny" : "DNS nog bij Cloudflare (oude website live)", info: ns };
    }),
    timed("site_live", async () => {
      const r = await get("https://www.evchargeking.com/nl/"); const srv = r.headers.get("server") || "";
      const bunny = /bunny/i.test(srv);
      return { ok: r.status < 400 ? (bunny ? true : "warn") : false, detail: `HTTP ${r.status} · ${bunny ? "nieuwe site (Bunny)" : srv.toLowerCase().includes("cloudflare") ? "oude site (Odoo via Cloudflare)" : srv || "?"}` };
    }),
    timed("site_preview", async () => { const r = await get("https://evchargeking-website.b-cdn.net/assets/shop-catalog.json"); const j = await r.json(); return { ok: r.ok, detail: `HTTP ${r.status} · ${Object.keys(j.products || {}).length} producten in de catalogus` }; }),
    timed("shop", async () => { const j = await (await get(`${SB}/functions/v1/evck-shop/`)).json(); return { ok: j.ok && j.payments === "mollie-live" ? true : j.ok ? "warn" : false, detail: `betalingen ${j.payments} · e-mail ${j.mail_check}`, info: j }; }),
    timed("mollie", async () => {
      if (!MOL) return { ok: false, detail: "geen Mollie-sleutel" };
      const r = await get("https://api.mollie.com/v2/payments?limit=1", { headers: { authorization: `Bearer ${MOL}` } }); const j = await r.json();
      const p = j._embedded?.payments?.[0];
      return { ok: r.ok ? (MOL.startsWith("live_") ? true : "warn") : false, detail: `${MOL.startsWith("live_") ? "live" : "test"} · laatste betaling ${p ? new Date(p.createdAt).toLocaleString("nl-BE", { timeZone: "Europe/Brussels" }) + " (" + p.status + ")" : "—"}` };
    }),
    timed("odoo", async () => {
      const v = await rpc("common", "version", []); await odoo("res.partner", "search_count", [[["id", "=", 1]]]);
      let pay = "?"; try { await odoo("payment.provider", "search_count", [[]]); pay = "ja"; } catch { pay = "nee"; }
      return { ok: pay === "ja" ? true : "warn", detail: `Odoo ${v.server_version} · aanmelden OK · betalingen boeken: ${pay === "ja" ? "OK" : "geen recht (Administratie: Instellingen)"}` };
    }),
    timed("mail", async () => {
      const ok = await setting("mail_ok_at"), last = await setting("mail_last");
      let l: any = null; try { l = last ? JSON.parse(last) : null; } catch { /* */ }
      return { ok: ok ? true : "warn", detail: ok ? `noreply@evchargeking.com werkt sinds ${new Date(ok).toLocaleString("nl-BE", { timeZone: "Europe/Brussels" })}` : `via noreply@belinus.com · evchargeking.com wacht op DNS${l?.error ? " · " + l.error : ""}` };
    }),
    timed("pdf", async () => { const r = await get("https://mc-o3dciawlm0.bunny.run/health"); return { ok: r.ok, detail: `HTTP ${r.status}` }; }),
    timed("jobs", async () => {
      const { data, error } = await db.rpc("evck_cron_status"); if (error) throw new Error(error.message);
      const bad = (data || []).filter((j: any) => !j.active || (j.last_status && j.last_status !== "succeeded"));
      return { ok: bad.length ? false : true, detail: `${(data || []).length} geplande taken${bad.length ? " · " + bad.map((j: any) => j.job).join(", ") + " met fout" : " · alles OK"}`, info: data };
    }),
    timed("errors", async () => {
      const { data } = await db.from("evck_orders").select("number,events,created_at").gte("created_at", new Date(Date.now() - 14 * 864e5).toISOString()).eq("test", false).limit(500);
      const list: any[] = [];
      for (const o of data || []) for (const e of o.events || []) for (const k of ["odoo_error", "odoo_tx_error", "mail_error", "doc_error", "mollie_error", "odoo_warning"]) if (e[k]) list.push({ order: o.number, at: e.at, kind: k, text: String(e[k]).slice(0, 160) });
      list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      return { ok: list.length ? "warn" : true, detail: list.length ? `${list.length} meldingen in 14 dagen` : "geen fouten in 14 dagen", info: list.slice(0, 20) };
    }),
    timed("config", async () => {
      const has = (k: string) => !!Deno.env.get(k);
      const items = { EVCK_ALLOW_LIVE: Deno.env.get("EVCK_ALLOW_LIVE") === "1", EVCK_LIVE_TEST_off: !has("EVCK_LIVE_TEST"), EVCK_MAIL_BCC: has("EVCK_MAIL_BCC"), EVCK_PDF_KEY: has("EVCK_PDF_KEY"), EVCK_MAILGUN_KEY: has("EVCK_MAILGUN_KEY"), ODOO_API_KEY: has("ODOO_API_KEY"), EVCK_ADMIN_PASSWORD: has("EVCK_ADMIN_PASSWORD") };
      const miss = Object.entries(items).filter(([, v]) => !v).map(([k]) => k);
      return { ok: miss.length ? "warn" : true, detail: miss.length ? "ontbreekt: " + miss.join(", ") : "alle instellingen aanwezig", info: items };
    }),
  ]);
  return json(req, { at: new Date().toISOString(), checks });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  const path = new URL(req.url).pathname.replace(/^.*\/evck-admin/, "") || "/";
  try {
    if (req.method === "POST" && path === "/track") return await track(req);
    if (req.method === "POST" && path === "/login") return await login(req);
    const R: Record<string, (r: Request) => Promise<Response>> = { "/stats": stats, "/products": products, "/system": system, "/messages": messages, "/transactions": transactions, "/template": template };
    if (req.method === "POST" && R[path]) {
      if (!(await tokenOk(req))) return json(req, { error: "unauthorized" }, 401);
      return await R[path](req);
    }
    return json(req, { error: "not_found" }, 404);
  } catch (e) { console.error(e); return json(req, { error: "server" }, 500); }
});
