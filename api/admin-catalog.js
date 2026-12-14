// api/admin-catalog.js
// Owner-only. Lets the admin page (admin-orders.html) manage, WITHOUT opening Supabase:
//   - prices: MRP / Retailer / Distributor per pack, Hotel (Branded / Unbranded) per kg
//   - product + kit images (uploaded to Supabase Storage bucket "product-images")
//   - partners: see every Distributor / Retailer / Hotel signup, Approve / Reject / set back to Pending / Delete
// Same protection as admin-orders.js: the ADMIN_PASSWORD environment variable. Closed (503) if it is not set.

'use strict';
const crypto = require('crypto');
const { getSupabaseAdmin } = require('./_supabase-admin');
const P = require('./_pricing');

const ALLOWED_ORIGINS = ['https://akkspices.in', 'https://www.akkspices.in'];
const BUCKET = 'product-images';
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const STATUSES = ['pending', 'approved', 'rejected'];
const UUID = /^[0-9a-f-]{36}$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}


// id = lowercase letters + digits only (works inside cart keys like garammasala_100g)
function makeProductId(name, taken) {
  let base = String(name || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14);
  if (base.length < 3) base = 'item' + base;
  let id = base, n = 2;
  while (taken.has(id) || P.RESERVED_IDS.includes(id)) { id = base.slice(0, 16) + n; n++; }
  return id;
}
const PRODUCT_KEY = /^p:([a-z0-9]{3,20})$/;

async function readCatalog(admin) {
  const r = await admin.from('site_catalog').select('data, updated_at').eq('id', 'main').maybeSingle();
  if (r.error) {
    if (/site_catalog/.test(r.error.message || '') || r.error.code === '42P01' || r.error.code === 'PGRST205') {
      const e = new Error('setup_needed'); e.setup = true; throw e;
    }
    throw r.error;
  }
  if (r.data && r.data.data) return { catalog: P.validateCatalog(r.data.data), saved: true, updated: r.data.updated_at };
  return { catalog: P.defaultCatalog(), saved: false, updated: null };
}
async function writeCatalog(admin, catalog) {
  const clean = P.validateCatalog(catalog);
  const up = await admin.from('site_catalog').upsert({ id: 'main', data: clean, updated_at: new Date().toISOString() });
  if (up.error) throw up.error;
  P.forceRefreshNext();
  return clean;
}

module.exports = async (req, res) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return res.status(503).json({ error: 'admin_not_configured' });
  const b = req.body || {};
  if (typeof b.password !== 'string' || !safeEqual(b.password, expected)) {
    await sleep(900);
    return res.status(401).json({ error: 'wrong_password' });
  }
  const admin = getSupabaseAdmin();
  if (!admin) return res.status(503).json({ error: 'not_configured' });

  try {
    // ---------------- prices + images ----------------
    if (b.action === 'get_catalog') {
      const c = await readCatalog(admin);
      return res.status(200).json({ ok: true, ...c });
    }
    if (b.action === 'save_catalog') {
      let clean;
      try {
        // images are managed by upload/remove actions, so keep the ones already saved
        const cur = await readCatalog(admin);
        const incoming = Object.assign({}, b.catalog, { images: cur.catalog.images, custom: cur.catalog.custom });
        clean = await writeCatalog(admin, incoming);
      } catch (e) { if (e.setup) throw e; return res.status(400).json({ error: e.message }); }
      return res.status(200).json({ ok: true, catalog: clean });
    }
    if (b.action === 'upload_image') {
      const key = String(b.key || '');
      const pm = PRODUCT_KEY.exec(key);
      if (!pm && !P.CATALOG_IMAGE_KEYS.includes(key)) return res.status(400).json({ error: 'Unknown image slot.' });
      const ext = MIME_EXT[b.contentType];
      if (!ext) return res.status(400).json({ error: 'Only JPG, PNG or WEBP pictures are allowed.' });
      const buf = Buffer.from(String(b.dataBase64 || ''), 'base64');
      if (!buf.length) return res.status(400).json({ error: 'Empty file.' });
      if (buf.length > MAX_IMAGE_BYTES) return res.status(400).json({ error: 'Picture is too big (max 3 MB).' });
      const cur = await readCatalog(admin);
      const prod = pm && cur.catalog.custom.find((x) => x.id === pm[1]);
      if (pm && !prod) return res.status(404).json({ error: 'Product not found. Save the product first.' });
      const path = (pm ? 'p-' + pm[1] : key) + '-' + Date.now() + '.' + ext;
      const up = await admin.storage.from(BUCKET).upload(path, buf, { contentType: b.contentType, cacheControl: '31536000', upsert: false });
      if (up.error) {
        if (/bucket/i.test(up.error.message || '')) return res.status(503).json({ error: 'setup_needed' });
        throw up.error;
      }
      const url = admin.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
      if (prod) prod.image = url; else cur.catalog.images[key] = url;
      await writeCatalog(admin, cur.catalog);
      return res.status(200).json({ ok: true, url });
    }
    if (b.action === 'remove_image') {
      const key = String(b.key || '');
      const pm = PRODUCT_KEY.exec(key);
      if (!pm && !P.CATALOG_IMAGE_KEYS.includes(key)) return res.status(400).json({ error: 'Unknown image slot.' });
      const cur = await readCatalog(admin);
      if (pm) { const prod = cur.catalog.custom.find((x) => x.id === pm[1]); if (prod) prod.image = ''; }
      else delete cur.catalog.images[key];            // back to the original picture that ships with the website
      await writeCatalog(admin, cur.catalog);
      return res.status(200).json({ ok: true });
    }

    // ---------------- products added by the admin ----------------
    if (b.action === 'save_product') {
      const cur = await readCatalog(admin);
      const inp = b.product || {};
      const list = cur.catalog.custom.slice();
      let id = String(inp.id || '');
      const idx = id ? list.findIndex((x) => x.id === id) : -1;
      if (id && idx < 0) return res.status(404).json({ error: 'Product not found.' });
      if (!id) id = makeProductId(inp.name, new Set(list.map((x) => x.id)));
      const next = {
        id, name: P.normName(inp.name), hsn: String(inp.hsn || '').trim(),
        image: idx >= 0 ? list[idx].image : '',               // pictures change only through upload / remove
        shop: !!inp.shop, active: inp.active !== false, sizes: inp.sizes || {}, ladi: Array.isArray(inp.ladi) ? inp.ladi : [],
      };
      if (idx >= 0) list[idx] = next; else list.push(next);
      let clean;
      try { clean = await writeCatalog(admin, Object.assign({}, cur.catalog, { custom: list })); }
      catch (e) { if (e.setup) throw e; return res.status(400).json({ error: e.message }); }
      return res.status(200).json({ ok: true, id, catalog: clean });
    }
    if (b.action === 'delete_product') {
      const id = String(b.id || '');
      const cur = await readCatalog(admin);
      if (!cur.catalog.custom.some((x) => x.id === id)) return res.status(404).json({ error: 'Product not found.' });
      const clean = await writeCatalog(admin, Object.assign({}, cur.catalog, { custom: cur.catalog.custom.filter((x) => x.id !== id) }));
      return res.status(200).json({ ok: true, catalog: clean });
    }

    // ---------------- income / dues report: ALL orders, only the fields the report needs ----------------
    // (the orders list in admin-orders.js only loads the latest 500 / 300, which would make yearly totals too low)
    if (b.action === 'report_data') {
      const fetchAll = async (table, cols) => {
        const out = [];
        for (let from = 0; from < 50000; from += 1000) {
          const r = await admin.from(table).select(cols).order('created_at', { ascending: false }).order('id').range(from, from + 999);
          if (r.error) throw r.error;
          const rows = r.data || [];
          out.push(...rows);
          if (rows.length < 1000) break;
        }
        return out;
      };
      const retail = (await fetchAll('retail_orders', 'id, order_ref, created_at, status, total_amount, customer_name, customer_phone, items')).map((o) => ({
        id: o.id, order_ref: o.order_ref, created_at: o.created_at, status: o.status, total_amount: o.total_amount,
        customer_name: o.customer_name, customer_phone: o.customer_phone,
        items: (Array.isArray(o.items) ? o.items : []).filter((i) => i && i.key === 'meta'),   // only the payments record of manual invoices
      }));
      const po = await fetchAll('partner_orders', 'id, order_ref, created_at, status, total_amount, partner_id');
      const ids = [...new Set(po.map((o) => o.partner_id).filter(Boolean))];
      const byId = {};
      for (let i = 0; i < ids.length; i += 100) {
        const pr = await admin.from('partners').select('id, business_name, contact_name, phone, partner_type').in('id', ids.slice(i, i + 100));
        (pr.data || []).forEach((p) => { byId[p.id] = p; });
      }
      return res.status(200).json({ ok: true, orders: retail, partnerOrders: po.map((o) => ({ ...o, partner: byId[o.partner_id] || null })) });
    }

    // ---------------- partners ----------------
    if (b.action === 'list_partners') {
      const pr = await admin.from('partners').select('*').order('created_at', { ascending: false }).limit(1000);
      if (pr.error) throw pr.error;
      const emails = {};
      try {                                                    // emails live in Supabase Auth, not in the partners table
        const lu = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
        ((lu.data && lu.data.users) || []).forEach((u) => { emails[u.id] = u.email; });
      } catch (e) { /* email column just stays empty */ }
      const cnt = {};
      const po = await admin.from('partner_orders').select('partner_id').limit(5000);
      (po.data || []).forEach((o) => { cnt[o.partner_id] = (cnt[o.partner_id] || 0) + 1; });
      return res.status(200).json({
        ok: true,
        partners: (pr.data || []).map((p) => ({ ...p, email: emails[p.id] || '', order_count: cnt[p.id] || 0 })),
      });
    }
    if (b.action === 'set_partner_status') {
      const id = String(b.id || '');
      if (!UUID.test(id)) return res.status(400).json({ error: 'bad_id' });
      if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'Invalid status.' });
      const up = await admin.from('partners').update({ status: b.status }).eq('id', id).select('id, status').single();
      if (up.error) throw up.error;
      return res.status(200).json({ ok: true, partner: up.data });
    }
    if (b.action === 'delete_partner') {
      const id = String(b.id || '');
      if (!UUID.test(id)) return res.status(400).json({ error: 'bad_id' });
      const del = await admin.from('partners').delete().eq('id', id);
      if (del.error) {
        if (del.error.code === '23503') return res.status(409).json({ error: 'This partner already has orders, so it cannot be deleted. Use Reject instead (they will not be able to order).' });
        throw del.error;
      }
      try { await admin.auth.admin.deleteUser(id); } catch (e) { /* login removal is best-effort */ }
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    if (err && err.setup) return res.status(503).json({ error: 'setup_needed' });
    console.error('admin-catalog error:', err);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  }
};
