// evck-admin — EVChargeking admin portal API (evchargeking.com/admin/) and the anonymous visit counter.
//   POST /track            (public)  { path, lang, ref, utm_source, utm_medium, utm_campaign } -> counts one page view
//   POST /login            { password }                       -> { token } valid 12 hours
//   POST /stats            (Bearer token) { days }            -> visitors, page views, orders per day, top pages, sources, latest orders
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  const path = new URL(req.url).pathname.replace(/^.*\/evck-admin/, "") || "/";
  try {
    if (req.method === "POST" && path === "/track") return await track(req);
    if (req.method === "POST" && path === "/login") return await login(req);
    if (req.method === "POST" && path === "/stats") { if (!(await tokenOk(req))) return json(req, { error: "unauthorized" }, 401); return await stats(req); }
    return json(req, { error: "not_found" }, 404);
  } catch (e) { console.error(e); return json(req, { error: "server" }, 500); }
});
