// api/catalog.js
// PUBLIC, read-only. The website (shop, cart, checkout, partner portal, app) calls this to get the current
// prices and product images that you saved from the admin page. Contains no private data.
// If nothing has been saved yet it returns the built-in default prices, so the site works exactly as before.

'use strict';
const { getSupabaseAdmin } = require('./_supabase-admin');
const { defaultCatalog, validateCatalog } = require('./_pricing');

const ALLOWED_ORIGINS = ['https://akkspices.in', 'https://www.akkspices.in']
  .concat(String(process.env.EXTRA_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean));

module.exports = async (req, res) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=20, stale-while-revalidate=120');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let catalog = defaultCatalog(), updated = null;
  try {
    const admin = getSupabaseAdmin();
    if (admin) {
      const r = await admin.from('site_catalog').select('data, updated_at').eq('id', 'main').maybeSingle();
      if (!r.error && r.data && r.data.data) {
        catalog = validateCatalog(r.data.data); updated = r.data.updated_at;
        catalog.custom = catalog.custom.filter((x) => x.active);   // hidden products are not public
      }
    }
  } catch (e) { console.error('catalog:', e.message || e); }   // any problem -> default prices, never an error page
  return res.status(200).json({ catalog, updated });
};
