// api/admin-orders.js
// Vercel serverless function — returns the latest retail orders to the owner-only admin page
// (admin-orders.html) so you can print the customer invoice and the shipping label.
//
// SECURITY: retail_orders holds customer names, phones and addresses, so this endpoint is locked
// with a password that only exists as a Vercel environment variable (never in any file):
//   ADMIN_PASSWORD  -> choose a long one (12+ characters)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  -> already set for create-order.js
// If ADMIN_PASSWORD is not set this endpoint stays closed (503).

'use strict';
const { rejectUnlessAdmin } = require('./_adminGuard');
const crypto = require('crypto');
const { getSupabaseAdmin } = require('./_supabase-admin');
const SIGNATURE = require('./_signature');

const ALLOWED_ORIGINS = ['https://akkspices.in', 'https://www.akkspices.in'];

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (n) => Math.round(n * 100) / 100;
const txt = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

const PAY_MODES = ['UPI', 'Cash', 'Bank transfer'];
const todayIST = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

// The payments received on a manual invoice are kept in its "meta" item: payments = [{ date, amount, mode }].
// Older manual orders only have one payment label + date, which means "paid in full on that day".
function readPayments(items, total, createdAt) {
  const meta = (items || []).find((i) => i && i.key === 'meta') || {};
  if (Array.isArray(meta.payments)) {
    return meta.payments
      .map((p) => ({ date: String(p.date || ''), amount: round2(Number(p.amount) || 0), mode: String(p.mode || '') }))
      .filter((p) => p.amount > 0);
  }
  if (PAY_MODES.includes(meta.payment)) return [{ date: meta.paidOn || String(createdAt || '').slice(0, 10), amount: round2(total), mode: meta.payment }];
  return [];
}
// write the payments back into the meta item; fully paid -> status "confirmed", otherwise "placed" (payment pending)
function applyPayments(items, payments, total, curStatus) {
  const paid = round2(payments.reduce((t, p) => t + p.amount, 0));
  const due = Math.max(0, round2(total - paid));
  const full = payments.length > 0 && due < 0.005;
  const modes = [...new Set(payments.map((p) => p.mode))];
  const label = full ? (modes.length === 1 ? modes[0] : 'Mixed') : (payments.length ? 'Part paid' : 'Pending');
  const last = payments.length ? payments.map((p) => p.date).sort().slice(-1)[0] : null;
  const meta = { payments, payment: label, paidOn: full ? last : null };
  let found = false;
  const out = (items || []).map((i) => (i && i.key === 'meta' ? (found = true, { ...i, ...meta }) : i));
  if (!found) out.push({ key: 'meta', gstin: '', contact: '', ...meta });
  const status = full ? (['confirmed', 'shipped', 'delivered'].includes(curStatus) ? curStatus : 'confirmed') : 'placed';
  return { items: out, status, paid, due };
}

// Manual order (a retailer who ordered by phone/WhatsApp, not on the website) -> saved in retail_orders with an
// order_ref starting "MAN-", so you can print its Tax Invoice from the admin page. All amounts are recalculated here.
function buildManualOrder(o) {
  o = o || {};
  const isCust = o.customerType === 'customer';   // counter / walk-in sale at MRP: name and address may be left empty
  let name = txt(o.name, 80);
  if (isCust && name.length < 2) name = 'Walk-in customer';
  if (name.length < 2) throw new Error('Retailer / shop name is required.');
  let address = txt(o.address, 300), city = txt(o.city, 80), state = txt(o.state, 60);
  let pin = txt(o.pin, 10);
  if (isCust) {
    if (address.length < 4) address = 'Counter sale';
    if (city.length < 2) city = 'Samastipur';
    if (!state) state = 'Bihar';
    if (!pin) pin = '848101';
  }
  if (address.length < 4 || city.length < 2 || !state) throw new Error('Address, city and state are required.');
  if (!/^\d{6}$/.test(pin)) throw new Error('PIN code must be 6 digits.');
  const gstin = txt(o.gstin, 20).toUpperCase();
  if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) throw new Error('GSTIN must be 15 letters/digits (or leave it empty).');
  const payment = ['UPI', 'Cash', 'Bank transfer', 'Pending'].includes(o.payment) ? o.payment : 'Pending';

  const lines = Array.isArray(o.lines) ? o.lines : [];
  if (lines.length < 1 || lines.length > 30) throw new Error('Add 1 to 30 item lines.');
  let subtotal = 0;
  const items = lines.map((l) => {
    const product = txt(l && l.product, 80), size = txt(l && l.size, 40);
    const qty = Number(l && l.qty), rate = Number(l && l.rate);
    if (!product) throw new Error('Every item needs a product name.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) throw new Error('Quantity must be a whole number (1 or more).');
    if (!(rate > 0) || rate > 1000000) throw new Error('Rate must be more than 0.');
    const lineTotal = round2(rate * qty);
    subtotal += lineTotal;
    return { key: 'manual', product, size, price: round2(rate), qty, lineTotal };
  });
  subtotal = round2(subtotal);
  const delivery = round2(Number(o.delivery) || 0);
  if (delivery < 0 || delivery > 100000) throw new Error('Delivery charge is not valid.');
  if (delivery > 0) items.push({ key: 'delivery', product: 'Delivery / transport charges', size: '', price: delivery, qty: 1, lineTotal: delivery });
  // discount (manual invoices only) applies to the goods, not to delivery; the invoice total is always a whole rupee
  let discount = round2(Number(o.discount) || 0);
  if (discount < 0) throw new Error('Discount is not valid.');
  discount = Math.min(discount, subtotal);
  // GST charged EXTRA on top of the rates (only when the owner types a % for a customer who wants a GST bill). 0 / empty = the usual bill where
  // the GST is already inside the rates. It applies to the goods after discount; the delivery charge keeps its own (inclusive) GST.
  const gstExtra = round2(Number(o.gstExtra) || 0);
  if (gstExtra < 0 || gstExtra > 40) throw new Error('GST % must be between 0 and 40.');
  const gstAmount = gstExtra > 0 ? round2((subtotal - discount) * gstExtra / 100) : 0;
  const total = Math.round(subtotal - discount + gstAmount + delivery);
  // payment received when the invoice is made (optional): empty amount = paid in full, on the invoice date
  const payDate = isDay(o.paidOn) ? o.paidOn : (isDay(o.date) ? o.date : todayIST());
  const payments = [];
  if (payment !== 'Pending') {
    const hasAmt = !(o.paidAmount === undefined || o.paidAmount === null || String(o.paidAmount).trim() === '');
    const amt = hasAmt ? round2(Number(o.paidAmount)) : total;
    if (!(amt > 0) || amt > total + 0.004) throw new Error('Amount received must be more than 0 and not more than the invoice total (Rs ' + total + ').');
    payments.push({ date: payDate, amount: amt, mode: payment });
  }
  const meta = { key: 'meta', gstin, contact: txt(o.contact, 80) };
  if (gstExtra === 0 && o.noGst === true) meta.noGst = true;   // GST 0 on the form = normal invoice WITHOUT GST (older invoices without this flag keep their GST-inclusive look)
  if (gstExtra > 0) meta.gstExtra = gstExtra;                                // invoice shows the rates without GST and adds this GST on top
  if (o.customerType === 'distributor' || o.customerType === 'customer') meta.customerType = o.customerType;   // B2B invoice at distributor rates (MRP less 30%); retailer / hotel are told apart as before
  items.push(meta);
  const ap = applyPayments(items, payments, total, 'placed');

  let createdAt = null;
  if (o.date) {
    const d = new Date(String(o.date) + 'T12:00:00+05:30');
    if (isNaN(d) || d.getFullYear() < 2024 || d.getTime() > Date.now() + 36e5 * 36) throw new Error('Invoice date is not valid.');
    createdAt = d.toISOString();
  }
  const id = crypto.randomUUID();
  const ist = new Date(Date.now() + 5.5 * 36e5).toISOString().slice(2, 10).replace(/-/g, '');
  const row = {
    id,
    order_ref: 'MAN-' + ist + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
    items: ap.items,
    subtotal,
    discount,
    total_amount: total,
    customer_name: name,
    customer_phone: txt(o.phone, 20),
    address_line: address,
    city,
    state,
    pincode: pin,
    status: ap.status,
  };
  if (createdAt) row.created_at = createdAt;
  return row;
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

  const { password } = req.body || {};
  if (await rejectUnlessAdmin(req, res, password)) return;   // wrong password -> 401, 6 wrong in a row -> locked 15 minutes (429)

  const admin = getSupabaseAdmin();
  if (!admin) return res.status(503).json({ error: 'not_configured' });

  const { action } = req.body || {};
  try {
    if (action === 'create_manual') {
      let row;
      try { row = buildManualOrder(req.body.order); } catch (e) { return res.status(400).json({ error: e.message }); }
      const ins = await admin.from('retail_orders').insert(row).select().single();
      if (ins.error) throw ins.error;
      return res.status(200).json({ ok: true, order: ins.data });
    }
    if (action === 'update_manual') {
      // Correct a mistake on a manual invoice: everything is recalculated, the invoice NUMBER never changes,
      // and the payments already received are kept.
      const id = String((req.body || {}).id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad_id' });
      const cur = await admin.from('retail_orders').select('id, order_ref, status, items, total_amount, created_at').eq('id', id).like('order_ref', 'MAN-%').single();
      if (cur.error || !cur.data) return res.status(404).json({ error: 'Manual order not found' });
      let row;
      try { row = buildManualOrder(req.body.order); } catch (e) { return res.status(400).json({ error: e.message }); }
      const { id: _id, order_ref: _ref, ...upd } = row;
      const pays = readPayments(cur.data.items, Number(cur.data.total_amount), cur.data.created_at);
      const got = round2(pays.reduce((t, p) => t + p.amount, 0));
      if (got > row.total_amount + 0.004) return res.status(400).json({ error: 'Payments already received (Rs ' + got + ') are more than the new invoice total (Rs ' + row.total_amount + '). Remove a payment first.' });
      const ap = applyPayments(row.items, pays, row.total_amount, cur.data.status);
      upd.items = ap.items; upd.status = ap.status;
      const up = await admin.from('retail_orders').update(upd).eq('id', id).like('order_ref', 'MAN-%').select().single();
      if (up.error) throw up.error;
      return res.status(200).json({ ok: true, order: up.data });
    }
    if (action === 'add_manual_payment' || action === 'remove_manual_payment' || action === 'edit_manual_payment') {
      const b = req.body || {};
      const id = String(b.id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad_id' });
      const cur = await admin.from('retail_orders').select('id, order_ref, status, items, total_amount, created_at').eq('id', id).like('order_ref', 'MAN-%').single();
      if (cur.error || !cur.data) return res.status(404).json({ error: 'Manual order not found' });
      const total = Number(cur.data.total_amount) || 0;
      const pays = readPayments(cur.data.items, total, cur.data.created_at);
      if (action === 'add_manual_payment') {
        const amount = round2(Number(b.amount));
        const due = round2(total - pays.reduce((t, p) => t + p.amount, 0));
        if (!PAY_MODES.includes(b.mode)) return res.status(400).json({ error: 'Choose how the payment was made.' });
        if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
        if (amount > due + 0.004) return res.status(400).json({ error: 'Only Rs ' + due + ' is still due on this invoice.' });
        const date = isDay(b.date) ? b.date : todayIST();
        if (date > todayIST()) return res.status(400).json({ error: 'Payment date cannot be in the future.' });
        pays.push({ date, amount, mode: b.mode });
      } else if (action === 'edit_manual_payment') {
        // correct the date / mode / amount of a payment that was already recorded (also on a fully paid invoice)
        const k = Number(b.index);
        if (!Number.isInteger(k) || k < 0 || k >= pays.length) return res.status(400).json({ error: 'Payment not found.' });
        const amount = round2(Number(b.amount));
        if (!PAY_MODES.includes(b.mode)) return res.status(400).json({ error: 'Choose how the payment was made.' });
        if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
        if (!isDay(b.date)) return res.status(400).json({ error: 'Choose the payment date.' });
        if (b.date > todayIST()) return res.status(400).json({ error: 'Payment date cannot be in the future.' });
        const others = round2(pays.reduce((sum, p, i) => sum + (i === k ? 0 : p.amount), 0));
        if (others + amount > total + 0.004) return res.status(400).json({ error: 'Total payments would be more than the invoice total (Rs ' + total + ').' });
        pays[k] = { date: b.date, amount, mode: b.mode };
      } else {
        const k = Number(b.index);
        if (!Number.isInteger(k) || k < 0 || k >= pays.length) return res.status(400).json({ error: 'Payment not found.' });
        pays.splice(k, 1);
      }
      const ap = applyPayments(cur.data.items, pays, total, cur.data.status);
      const up = await admin.from('retail_orders').update({ items: ap.items, status: ap.status }).eq('id', id).like('order_ref', 'MAN-%');
      if (up.error) throw up.error;
      return res.status(200).json({ ok: true, received: ap.paid, due: ap.due, status: ap.status });
    }
    if (action === 'update_manual_payment') {
      // kept for older admin pages: "Mark paid" = receive the whole balance, "Pending" = forget all payments
      const b = req.body || {};
      const id = String(b.id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad_id' });
      if (![...PAY_MODES, 'Pending'].includes(b.payment)) return res.status(400).json({ error: 'Invalid payment mode' });
      const cur = await admin.from('retail_orders').select('id, order_ref, status, items, total_amount, created_at').eq('id', id).like('order_ref', 'MAN-%').single();
      if (cur.error || !cur.data) return res.status(404).json({ error: 'Manual order not found' });
      const total = Number(cur.data.total_amount) || 0;
      let pays = readPayments(cur.data.items, total, cur.data.created_at);
      if (b.payment === 'Pending') pays = [];
      else {
        const due = round2(total - pays.reduce((t, p) => t + p.amount, 0));
        if (due > 0.004) pays.push({ date: isDay(b.paid_on) ? b.paid_on : todayIST(), amount: due, mode: b.payment });
      }
      const ap = applyPayments(cur.data.items, pays, total, cur.data.status);
      const up = await admin.from('retail_orders').update({ items: ap.items, status: ap.status }).eq('id', id).like('order_ref', 'MAN-%');
      if (up.error) throw up.error;
      return res.status(200).json({ ok: true });
    }
    if (action === 'delete_manual') {
      const id = String((req.body || {}).id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad_id' });
      // only manual entries (order_ref MAN-...) can be deleted here; website orders are never touched
      const del = await admin.from('retail_orders').delete().eq('id', id).like('order_ref', 'MAN-%');
      if (del.error) throw del.error;
      return res.status(200).json({ ok: true });
    }

    const { data, error } = await admin
      .from('retail_orders')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) throw error;

    // Distributor / Retailer orders, each with the partner's business + address details (for the shipping label)
    let partnerOrders = [];
    const po = await admin.from('partner_orders').select('*').order('created_at', { ascending: false }).limit(300);
    if (!po.error && po.data && po.data.length) {
      const ids = [...new Set(po.data.map((o) => o.partner_id).filter(Boolean))];
      const pr = await admin.from('partners')
        .select('id, business_name, contact_name, phone, partner_type, district, address_line, city, state, pincode, delivery_address, gst_number')
        .in('id', ids);
      const byId = {};
      (pr.data || []).forEach((p) => { byId[p.id] = p; });
      partnerOrders = po.data.map((o) => ({ ...o, partner: byId[o.partner_id] || null }));
    }
    return res.status(200).json({ orders: data || [], partnerOrders, signature: SIGNATURE });
  } catch (err) {
    console.error('admin-orders error:', err);
    return res.status(500).json({ error: 'Failed to load orders' });
  }
};
