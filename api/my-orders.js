// api/my-orders.js
// "Orders" tab of the Android app: returns the shop orders of the logged-in customer.
// The customer is identified ONLY by the Supabase login token (mobile OTP verified), never by anything typed in the request,
// so nobody can read another person's orders. Orders are matched on the verified mobile number.
'use strict';

const { getSupabaseAdmin } = require('./_supabase-admin');

const ALLOWED_ORIGINS = ['https://akkspices.in', 'https://www.akkspices.in']
  .concat(String(process.env.EXTRA_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean));

module.exports = async (req, res) => {
  const origin = req.headers.origin || '';
  if (origin && ALLOWED_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ error: 'forbidden_origin' });

  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) return res.status(401).json({ error: 'login_required' });

  try {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin.auth.getUser(m[1]);
    if (error || !data || !data.user) return res.status(401).json({ error: 'login_required' });

    const phone = String(data.user.phone || '').replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(phone)) return res.status(200).json({ orders: [] });

    const { data: rows, error: e2 } = await admin
      .from('retail_orders')
      .select('id, order_ref, created_at, status, total_amount, items')
      .eq('customer_phone', phone)
      .order('created_at', { ascending: false })
      .limit(20);
    if (e2) throw e2;

    const orders = (rows || []).map((o) => ({
      id: o.id,
      order_ref: o.order_ref,
      created_at: o.created_at,
      status: o.status,
      total: o.total_amount,
      items: (Array.isArray(o.items) ? o.items : [])
        .filter((i) => i && i.key !== 'meta')
        .map((i) => ({ key: i.key, product: i.product, size: i.size, qty: i.qty, lineTotal: i.lineTotal })),
    }));
    return res.status(200).json({ orders });
  } catch (err) {
    console.error('my-orders error:', err);
    return res.status(500).json({ error: 'server_error' });
  }
};
