// api/_pricing.js
// Canonical prices used by the serverless payment functions to compute the
// amount that gets charged. The browser NEVER gets to decide the amount —
// it only tells us WHAT the customer/partner wants (product keys / kit
// name); this file decides what that costs.
//
// IMPORTANT: if you ever change a price in checkout.html / cart.html
// (RETAIL_PRODUCTS below) or in partner/partner-config.js (DISTRIBUTOR_PRICE
// / KITS below), update BOTH places. They are kept separate on purpose
// (this is a static site with no shared build step) but must always match.

'use strict';

// ---------- Retail (Shop / Cart / Checkout) ----------
const RETAIL_PRODUCTS = {
  turmeric_100g: { name: 'Turmeric Powder',   price: 48,  weight: '100g' },
  turmeric_200g: { name: 'Turmeric Powder',   price: 96,  weight: '200g' },
  turmeric_500g: { name: 'Turmeric Powder',   price: 235, weight: '500g' },
  chilli_100g:   { name: 'Red Chilli Powder', price: 60,  weight: '100g' },
  chilli_200g:   { name: 'Red Chilli Powder', price: 132, weight: '200g' },
  chilli_500g:   { name: 'Red Chilli Powder', price: 310, weight: '500g' },
  dhaniya_100g:  { name: 'Dhaniya Powder',    price: 42,  weight: '100g' },
  dhaniya_200g:  { name: 'Dhaniya Powder',    price: 88,  weight: '200g' },
  dhaniya_500g:  { name: 'Dhaniya Powder',    price: 210, weight: '500g' },
};

const MAX_QTY_PER_LINE = 500; // sanity cap, not a real business limit

// ---- Weight-based delivery (India Post Parcel Retail, "Other States" column, effective 01.08.2026,
// + 18% GST, rounded up to the next rupee). One nationwide price per weight slab.
// Parcel weight = product weight + packing allowance. Weigh a real packed order and adjust the two
// PACK_* numbers if needed. Must match the same block in checkout.html.
const PACK_BOX_G = 50;        // outer box / mailer per order
const PACK_PER_UNIT_G = 10;   // pouch + padding per pack
const DELIVERY_SLABS = [      // [max grams, charge in rupees incl. GST]
  [500, 85], [1000, 135], [1500, 202], [2000, 283], [3000, 398], [4000, 496], [5000, 608],
];
const DELIVERY_PER_EXTRA_KG = 107; // beyond 5 kg: each extra kg (or part) incl. GST

// Samastipur Town: AKK delivers by hand, so NO delivery charge here. Add more PIN codes to extend.
const LOCAL_FREE_PINS = ['848101'];
// Retailers can order only where AKK has a distributor point (keep in sync with RETAILER_OPEN_AREAS in partner/partner-config.js).
// To open a new district: add its name (lower case) here AND in RETAILER_OPEN_AREAS.
const RETAILER_OPEN_DISTRICTS = ['samastipur'];
function isRetailerAreaOpen(partner) {
  const d = String((partner && partner.district) || '').trim().toLowerCase();
  return RETAILER_OPEN_DISTRICTS.includes(d) || isLocalDelivery(partner && partner.pincode);
}

// Hotels / Restaurants: same idea. Keep in sync with HOTEL_OPEN_AREAS in partner/partner-config.js.
const HOTEL_OPEN_DISTRICTS = ['samastipur'];
function isHotelAreaOpen(partner) {
  const d = String((partner && partner.district) || '').trim().toLowerCase();
  return HOTEL_OPEN_DISTRICTS.includes(d) || isLocalDelivery(partner && partner.pincode);
}

function isLocalDelivery(pin) {
  return LOCAL_FREE_PINS.includes(String(pin || '').trim());
}

function deliveryChargeForGrams(g) {
  if (!(g > 0)) return 0;
  for (const [max, fee] of DELIVERY_SLABS) if (g <= max) return fee;
  return 608 + Math.ceil((g - 5000) / 1000) * DELIVERY_PER_EXTRA_KG;
}

function round2(n) { return Math.round(n * 100) / 100; }

// items: [{ key, qty }] as sent by the browser. Throws on anything invalid
// rather than silently clamping, so a bad request fails loudly.
function computeRetailOrder(items, location) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('empty_cart');
  let subtotal = 0;
  let productGrams = 0, units = 0;
  const lineItems = items.map(({ key, qty }) => {
    const p = RETAIL_PRODUCTS[key];
    const q = Number(qty);
    if (!p) throw new Error('unknown_product');
    if (!Number.isInteger(q) || q <= 0 || q > MAX_QTY_PER_LINE) throw new Error('invalid_qty');
    const lineTotal = round2(p.price * q);
    subtotal += lineTotal;
    productGrams += parseInt(p.weight, 10) * q;
    units += q;
    return { key, product: p.name, size: p.weight, price: p.price, qty: q, lineTotal };
  });
  subtotal = round2(subtotal);
  const discount = 0; // no discount codes / offers
  const parcelWeightG = productGrams + units * PACK_PER_UNIT_G + PACK_BOX_G;
  const local = isLocalDelivery(location && location.pin) && /^bihar$/i.test(String((location && location.state) || '').trim());
  const deliveryCharge = local ? 0 : deliveryChargeForGrams(parcelWeightG); // Samastipur Town = free hand delivery
  const total = round2(subtotal - discount + deliveryCharge);
  return { lineItems, subtotal, discount, deliveryCharge, parcelWeightG, total };
}

// ---------- Distributor kits (Partner Dashboard) ----------
// Mirrors partner/partner-config.js DISTRIBUTOR_PRICE + KITS exactly.
const DISTRIBUTOR_PRICE = {
  'Turmeric Powder': { '50g': 17, '100g': 34, '200g': 67, '500g': 165 },
  'Red Chilli Powder': { '50g': 23, '100g': 42, '200g': 92, '500g': 217 },
  'Dhaniya Powder': { '50g': 15, '100g': 29, '200g': 62, '500g': 147 },
  'Ladi Pouch Pack': { '3 ladi': 210.00 },
  'Turmeric Ladi Pouch (10)': { '1 ladi': 70.00 }, 'Red Chilli Ladi Pouch (10)': { '1 ladi': 70.00 }, 'Dhaniya Ladi Pouch (10)': { '1 ladi': 70.00 }
};


// ---------------------------------------------------------------------------------------------
// Distributor / Retailer custom orders (placed from the partner portal, paid by UPI)
// Quantities are in BUNDLES (2 KG: 50g x40, 100g x20, 200g x10, 500g x4; ladi pack = 1 bundle of 3 ladi).
// Prices per pack come from the tier's table; everything is recalculated here so the UPI amount is trusted.
// ---------------------------------------------------------------------------------------------
const RETAILER_PRICE = {
  'Turmeric Powder': { '50g': 19, '100g': 38, '200g': 77, '500g': 188 },
  'Red Chilli Powder': { '50g': 26, '100g': 48, '200g': 106, '500g': 248 },
  'Dhaniya Powder': { '50g': 18, '100g': 34, '200g': 70, '500g': 168 },
  'Ladi Pouch Pack': { '3 ladi': 240.00 },
  'Turmeric Ladi Pouch (10)': { '1 ladi': 80.00 }, 'Red Chilli Ladi Pouch (10)': { '1 ladi': 80.00 }, 'Dhaniya Ladi Pouch (10)': { '1 ladi': 80.00 }
};
const BUNDLE_PACKS = { '50g': 40, '100g': 20, '200g': 10, '500g': 4 };
const LADI_PRODUCT = 'Ladi Pouch Pack';
const LADI_SIZE = '3 ladi';
const LADI_GRAMS = 450;
const LADI_SINGLE_SIZE = '1 ladi';   // one ladi of ONE masala: ordered per ladi (qty 1 = 1 ladi). Built-in: 10 pouches x 15g = 150g
const LADI_META = {
  'Turmeric Ladi Pouch (10)': { pouch: 10, pouches: 10, grams: 150 },
  'Red Chilli Ladi Pouch (10)': { pouch: 10, pouches: 10, grams: 150 },
  'Dhaniya Ladi Pouch (10)': { pouch: 10, pouches: 10, grams: 150 },
};
// Retailers order by the PIECE (qty = number of packs), at least RETAILER_MIN_PIECES of every 50g / 100g / 200g / 500g line they order.
// Distributors order in 2 KG bundles (BUNDLE_PACKS). Ladi products keep their own units for everyone.
const RETAILER_MIN_PIECES = 3;
const HANGER_CHARGE = 25;       // optional hanger when fewer than HANGER_FREE_BUNDLES ladi bundles are ordered
const HANGER_FREE_BUNDLES = 5;  // 5 or more ladi bundles: hanger is free
const PARTNER_DELIVERY_LABEL = 'Delivery charges (Bihar)';

// Hotel / Restaurant bulk: per KG, minimum 5 kg per line, Branded / Unbranded. Keep in sync with HOTEL_PRICE in partner/partner-config.js.
const HOTEL_MIN_KG = 5;
const HOTEL_PRICE = {
  Branded:    { 'Turmeric Powder': 410, 'Red Chilli Powder': 460, 'Dhaniya Powder': 375 },
  Unbranded: { 'Turmeric Powder': 335, 'Red Chilli Powder': 360, 'Dhaniya Powder': 290 },
};
const HOTEL_RE = /^(Turmeric Powder|Red Chilli Powder|Dhaniya Powder) \((Branded|Unbranded) bulk\)$/;
const HOTEL_PACK_KG = 5;   // hotels buy in 5 kg packs: qty 1 = 5 kg, 2 = 10 kg (size "5000g", price = 5 x rate per kg)
function computeHotelOrder(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('empty_cart');
  const items = [], seen = new Set();
  let total = 0;
  for (const l of lines) {
    const m = HOTEL_RE.exec(String(l && l.product));
    const size = l && l.size;
    if (!m || (size !== '5000g' && size !== '1000g')) throw new Error('unknown_product');
    const perKg = HOTEL_PRICE[m[2]][m[1]];
    const pack = size === '5000g';                       // "1000g" = older per-kg format, still accepted (minimum 5 kg)
    const price = pack ? perKg * HOTEL_PACK_KG : perKg;
    const q = Number(l.qty);
    if (!Number.isInteger(q) || q <= 0 || q > MAX_QTY_PER_LINE) throw new Error('invalid_qty');
    if (!pack && q < HOTEL_MIN_KG) throw new Error('min_qty');
    if (seen.has(l.product + size)) throw new Error('invalid_qty');
    seen.add(l.product + size);
    const lineTotal = round2(q * price);
    items.push({ product: l.product, size, qty: q, price, lineTotal });
    total += lineTotal;
  }
  return { items, total: round2(total) };
}

function partnerTierPrice(product, size, tier) {
  const table = tier === 'retailer' ? RETAILER_PRICE : DISTRIBUTOR_PRICE;
  return table[product] && table[product][size];
}

// lines: [{ product, size, qty }]  (qty = bundles). Returns { items (stored in packs), total }.
function computePartnerOrder(lines, tier, partnerPin, wantsHanger, opts) {
  opts = opts || {};
  if (tier === 'hotel') return computeHotelOrder(lines);
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('empty_cart');
  const items = [];
  const seen = new Set();
  let goods = 0, grams = 0, packsTotal = 0, ladiBundles = 0;
  for (const l of lines) {
    const product = l && l.product;
    let size = l && l.size;
    if (size === '3 ladi (450g)') size = '3 ladi';   // older pages still send the long label
    const price = partnerTierPrice(product, size, tier);
    if (price === undefined) throw new Error('unknown_product');
    const q = Number(l.qty);
    if (!Number.isInteger(q) || q <= 0 || q > MAX_QTY_PER_LINE) throw new Error('invalid_qty');
    const key = product + '|' + size;
    if (seen.has(key)) throw new Error('invalid_qty');
    seen.add(key);
    const isLadi = product === LADI_PRODUCT && size === LADI_SIZE;
    const isSingleLadi = size === LADI_SINGLE_SIZE;        // a single-masala ladi (built-in, or added from the admin page)
    const byPiece = tier === 'retailer' && !isLadi && !isSingleLadi;        // retailer standard packs: qty = pieces
    if (byPiece && !opts.pieces) throw new Error('page_outdated');          // an old cached page would send BUNDLES: refuse instead of mis-charging
    if (byPiece && q < RETAILER_MIN_PIECES) throw new Error('min_qty');
    const unit = (isLadi || isSingleLadi || byPiece) ? 1 : BUNDLE_PACKS[size];
    if (!unit) throw new Error('unknown_product');
    const packs = q * unit;
    const lineTotal = round2(packs * price);
    items.push({ product, size, qty: packs, price, lineTotal });
    goods += lineTotal;
    grams += packs * (isLadi ? LADI_GRAMS : isSingleLadi ? ((LADI_META[product] || {}).grams || 150) : parseInt(size, 10));
    packsTotal += packs;
    if (isLadi) ladiBundles += q;
  }
  let total = goods;
  if (ladiBundles >= HANGER_FREE_BUNDLES) {
    items.push({ product: 'Ladi Hanger', size: '1 pc', qty: 1, price: 0, lineTotal: 0 });            // free with 5+ bundles
  } else if (ladiBundles > 0 && wantsHanger) {
    items.push({ product: 'Ladi Hanger', size: '1 pc', qty: 1, price: HANGER_CHARGE, lineTotal: HANGER_CHARGE });
    total += HANGER_CHARGE;
  }
  // Retailers pay NO delivery charge: the order is delivered directly by the AKK distributor point of their district.
  // (Distributor kits include delivery in the kit price; the online shop charges delivery. Neither is changed here.)
  return { items, total: round2(total) };
}

const KIT_ITEMS = {
  'Starter Kit': [
    { product: 'Turmeric Powder', size: '50g', qty: 160 },
    { product: 'Turmeric Powder', size: '100g', qty: 20 },
    { product: 'Turmeric Powder', size: '200g', qty: 10 },
    { product: 'Turmeric Powder', size: '500g', qty: 10 },
    { product: 'Red Chilli Powder', size: '50g', qty: 40 },
    { product: 'Red Chilli Powder', size: '100g', qty: 40 },
    { product: 'Red Chilli Powder', size: '200g', qty: 12 },
    { product: 'Red Chilli Powder', size: '500g', qty: 20 },
    { product: 'Dhaniya Powder', size: '50g', qty: 120 },
    { product: 'Dhaniya Powder', size: '100g', qty: 60 },
    { product: 'Dhaniya Powder', size: '200g', qty: 20 },
    { product: 'Dhaniya Powder', size: '500g', qty: 8 },
    { product: 'Ladi Pouch Pack', size: '3 ladi', qty: 25 },
  ],
  'Growth Kit': [
    { product: 'Turmeric Powder', size: '50g', qty: 320 },
    { product: 'Turmeric Powder', size: '100g', qty: 40 },
    { product: 'Turmeric Powder', size: '200g', qty: 20 },
    { product: 'Turmeric Powder', size: '500g', qty: 20 },
    { product: 'Red Chilli Powder', size: '50g', qty: 80 },
    { product: 'Red Chilli Powder', size: '100g', qty: 80 },
    { product: 'Red Chilli Powder', size: '200g', qty: 24 },
    { product: 'Red Chilli Powder', size: '500g', qty: 40 },
    { product: 'Dhaniya Powder', size: '50g', qty: 240 },
    { product: 'Dhaniya Powder', size: '100g', qty: 120 },
    { product: 'Dhaniya Powder', size: '200g', qty: 40 },
    { product: 'Dhaniya Powder', size: '500g', qty: 16 },
    { product: 'Ladi Pouch Pack', size: '3 ladi', qty: 50 },
  ],
  'Business Kit': [
    { product: 'Turmeric Powder', size: '50g', qty: 640 },
    { product: 'Turmeric Powder', size: '100g', qty: 80 },
    { product: 'Turmeric Powder', size: '200g', qty: 40 },
    { product: 'Turmeric Powder', size: '500g', qty: 40 },
    { product: 'Red Chilli Powder', size: '50g', qty: 161 },
    { product: 'Red Chilli Powder', size: '100g', qty: 158 },
    { product: 'Red Chilli Powder', size: '200g', qty: 48 },
    { product: 'Red Chilli Powder', size: '500g', qty: 80 },
    { product: 'Dhaniya Powder', size: '50g', qty: 480 },
    { product: 'Dhaniya Powder', size: '100g', qty: 240 },
    { product: 'Dhaniya Powder', size: '200g', qty: 81 },
    { product: 'Dhaniya Powder', size: '500g', qty: 32 },
    { product: 'Ladi Pouch Pack', size: '3 ladi', qty: 100 },
  ],
};

// Kits carry NO delivery charge (transport depends on how the distributor wants the goods). Payable = goods, rounded to a whole rupee.
const KIT_DELIVERY_LABEL = 'Delivery charges (Bihar)';
const KIT_DELIVERY = { 'Starter Kit': 0, 'Growth Kit': 0, 'Business Kit': 0 };   // no delivery in the kit: the distributor chooses train / bus / courier and pays extra

function tierPrice(product, size) {
  const row = DISTRIBUTOR_PRICE[product];
  return row ? row[size] : undefined;
}

function computeKitOrder(kitName, partnerPin) {
  const spec = KIT_ITEMS[kitName];
  if (!spec) throw new Error('invalid_kit');
  let total = 0;
  const items = spec.map((it) => {
    const price = tierPrice(it.product, it.size);
    const lineTotal = round2(price * it.qty);
    total += lineTotal;
    return { product: it.product, size: it.size, qty: it.qty, price, lineTotal };
  });
  const delivery = KIT_DELIVERY[kitName] || 0; // delivery is the same everywhere and is charged extra
  if (delivery > 0) items.push({ product: KIT_DELIVERY_LABEL, size: '', qty: 1, price: delivery, lineTotal: delivery });
  total = Math.round(total + delivery);   // whole rupee: exactly Rs 25,000 / 50,000 / 1,00,000 (a few paise of round-off)
  return { items, total };
}


// ---------------------------------------------------------------------------------------------
// LIVE CATALOG (editable from the admin page, stored in Supabase table site_catalog, row id "main")
// The hard-coded tables above are the DEFAULTS. If the admin saves new prices, refreshPrices() copies them over the
// tables IN PLACE (so every function above keeps working unchanged). If the table is missing or empty, nothing changes.
// ---------------------------------------------------------------------------------------------
const MRP = {
  'Turmeric Powder': { '50g': 24, '100g': 48, '200g': 96, '500g': 235 },
  'Red Chilli Powder': { '50g': 33, '100g': 60, '200g': 132, '500g': 310 },
  'Dhaniya Powder': { '50g': 22, '100g': 42, '200g': 88, '500g': 210 },
  'Ladi Pouch Pack': { '3 ladi': 300 },
  'Turmeric Ladi Pouch (10)': { '1 ladi': 100 }, 'Red Chilli Ladi Pouch (10)': { '1 ladi': 100 }, 'Dhaniya Ladi Pouch (10)': { '1 ladi': 100 }   // 1 ladi = 10 pouches x Rs10
};
const CATALOG_IMAGE_KEYS = ['turmeric', 'chilli', 'dhaniya', 'kit-starter', 'kit-growth', 'kit-business'];

function buildCatalogFromTables() {
  const products = {};
  Object.keys(MRP).forEach((name) => {
    const sizes = {};
    Object.keys(MRP[name]).forEach((sz) => {
      sizes[sz] = { mrp: MRP[name][sz], retailer: RETAILER_PRICE[name][sz], distributor: DISTRIBUTOR_PRICE[name][sz] };
    });
    products[name] = { sizes };
  });
  return { products, hotel: JSON.parse(JSON.stringify(HOTEL_PRICE)), images: {}, custom: [] };
}
const DEFAULT_CATALOG = JSON.stringify(buildCatalogFromTables());   // frozen copy of the hard-coded defaults
function defaultCatalog() { return JSON.parse(DEFAULT_CATALOG); }


// ---- products added by the admin (custom) ----
const PACK_SIZES = ['50g', '100g', '200g', '500g'];       // packs a partner can order in bundles (BUNDLE_PACKS)
const SHOP_SIZES = ['100g', '200g', '500g'];              // packs the website / app shop can sell
const CUSTOM_MAX = 30;
const CUSTOM_NAME_RE = /^[\p{L}\p{N}\p{M} .,&()\/-]{2,40}$/u;   // no < > " ' ` so the name is safe inside any page
const CUSTOM_ID_RE = /^[a-z0-9]{3,20}$/;                   // letters+digits only: works in cart keys like garammasala_100g
const LADI_POUCH_PRICES = [10, 5];                        // pouch prices (Rs) a ladi pack can be made of
const ladiNameOf = (name, pouch) => name + ' Ladi Pouch (' + pouch + ')';
const RESERVED_IDS = ['turmeric', 'chilli', 'dhaniya', 'ladi', 'kit', 'custom'];
const STORAGE_URL_RE = /^https:\/\/[a-z0-9.-]+\/storage\/v1\/object\/public\/product-images\/[\w./-]+$/i;
const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ');

const BUILTIN_NAMES = Object.keys(defaultCatalog().products).map((n) => n.toLowerCase());   // from the frozen defaults, not the live tables

function validateCustomList(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('Products list is not valid.');
  if (list.length > CUSTOM_MAX) throw new Error('You can add at most ' + CUSTOM_MAX + ' products.');
  const ids = new Set(), names = new Set(BUILTIN_NAMES);
  return list.map((c) => {
    c = c || {};
    const id = String(c.id || '');
    if (!CUSTOM_ID_RE.test(id) || RESERVED_IDS.includes(id) || ids.has(id)) throw new Error('Product id is not valid.');
    ids.add(id);
    const name = normName(c.name);
    if (!CUSTOM_NAME_RE.test(name)) throw new Error('Product name must be 2-40 characters (letters, numbers, space . , & ( ) / -).');
    if (names.has(name.toLowerCase())) throw new Error('A product named "' + name + '" already exists.');
    names.add(name.toLowerCase());
    const hsn = String(c.hsn || '').trim();
    if (hsn && !/^\d{4,8}$/.test(hsn)) throw new Error(name + ': HSN code must be 4 to 8 digits.');
    const image = String(c.image || '');
    if (image && !STORAGE_URL_RE.test(image)) throw new Error(name + ': picture link is not valid.');
    const shop = !!c.shop, active = c.active !== false;
    const sizes = {};
    PACK_SIZES.forEach((sz) => {
      const s = (c.sizes || {})[sz];
      if (!s) return;
      const row = {};
      ['mrp', 'retailer', 'distributor'].forEach((f) => {
        const n = Math.round(Number(s[f]) * 100) / 100;
        if (!okNum(n)) throw new Error(name + ' ' + sz + ': ' + f.toUpperCase() + ' price must be a number above 0.');
        row[f] = n;
      });
      sizes[sz] = row;
    });
    // ladi pouch packs (Rs10 or Rs5 pouches): ordered by the ladi in the partner portal, never sold on the website
    const ladi = [], seenPouch = new Set();
    (Array.isArray(c.ladi) ? c.ladi : []).forEach((l) => {
      l = l || {};
      const pouch = Number(l.pouch);
      if (!LADI_POUCH_PRICES.includes(pouch) || seenPouch.has(pouch)) throw new Error(name + ': a ladi pouch pack must be for Rs 10 or Rs 5 pouches (each only once).');
      seenPouch.add(pouch);
      const pouches = Number(l.pouches), grams = Number(l.grams);
      if (!Number.isInteger(pouches) || pouches < 1 || pouches > 50) throw new Error(name + ' ladi (Rs' + pouch + '): pouches per ladi must be a whole number from 1 to 50.');
      if (!(grams > 0 && grams <= 500)) throw new Error(name + ' ladi (Rs' + pouch + '): grams per pouch must be above 0 (and at most 500).');
      const row = { pouch, pouches, grams: Math.round(grams * 10) / 10 };
      ['mrp', 'retailer', 'distributor'].forEach((f) => {
        const n = Math.round(Number(l[f]) * 100) / 100;
        if (!okNum(n)) throw new Error(name + ' ladi (Rs' + pouch + '): ' + f.toUpperCase() + ' price must be a number above 0.');
        row[f] = n;
      });
      const ln = ladiNameOf(name, pouch);
      if (names.has(ln.toLowerCase())) throw new Error('A product named "' + ln + '" already exists.');
      names.add(ln.toLowerCase());
      ladi.push(row);
    });
    ladi.sort((a, b) => b.pouch - a.pouch);
    if (!Object.keys(sizes).length && !ladi.length) throw new Error(name + ': choose at least one pack size or a ladi pouch pack.');
    if (shop && !sizes['100g']) throw new Error(name + ': to sell on the website / app the 100g pack is required.');
    return { id, name, hsn, image, shop, active, sizes, ladi };
  });
}

const okNum = (v) => typeof v === 'number' && isFinite(v) && v > 0 && v <= 1000000;

// Checks a catalog sent by the admin page. Returns a clean copy; throws Error(message) on anything wrong.
// Rates that used to carry paise before they were rounded to whole rupees. Any admin action that touches the catalog (a picture upload,
// saving a product ...) stores the WHOLE catalog, so a database row can still hold exactly these old numbers by accident. Such a value is
// treated as "never changed by the owner" and replaced by the current whole-rupee default. A rate the owner really typed is never touched.
const LEGACY_RATES = {
  retailer: {
    'Turmeric Powder': { '50g': 19.2, '100g': 38.4, '200g': 76.8 }, 'Red Chilli Powder': { '50g': 26.4, '200g': 105.6 }, 'Dhaniya Powder': { '50g': 17.6, '100g': 33.6, '200g': 70.4 },
  },
  distributor: {
    'Turmeric Powder': { '50g': 16.8, '100g': 33.6, '200g': 67.2, '500g': 164.5 }, 'Red Chilli Powder': { '50g': 23.1, '200g': 92.4 }, 'Dhaniya Powder': { '50g': 15.4, '100g': 29.4, '200g': 61.6 },
  },
};

function validateCatalog(cat) {
  const def = defaultCatalog();
  const out = { products: {}, hotel: { Branded: {}, Unbranded: {} }, images: {}, custom: [] };
  const src = cat && typeof cat === 'object' ? cat : {};
  Object.keys(def.products).forEach((name) => {
    out.products[name] = { sizes: {} };
    Object.keys(def.products[name].sizes).forEach((sz) => {
      const saved = (((src.products || {})[name] || {}).sizes || {})[sz];
      const s = saved === undefined ? def.products[name].sizes[sz] : (saved || {});   // never saved before (e.g. a product added later): use the built-in rate
      const row = {};
      ['mrp', 'retailer', 'distributor'].forEach((f) => {
        const n = Math.round(Number(s[f]) * 100) / 100;
        if (!okNum(n)) throw new Error(name + ' ' + sz + ': ' + f.toUpperCase() + ' price must be a number above 0.');
        row[f] = n;
      });
      ['retailer', 'distributor'].forEach((f) => {
        const legacy = ((LEGACY_RATES[f] || {})[name] || {})[sz];
        if (legacy !== undefined && Math.abs(row[f] - legacy) < 0.005) row[f] = def.products[name].sizes[sz][f];   // old paise rate left in the database: use the whole-rupee default
      });
      out.products[name].sizes[sz] = row;
    });
  });
  ['Branded', 'Unbranded'].forEach((kind) => {
    Object.keys(def.hotel[kind]).forEach((name) => {
      const n = Math.round(Number(((src.hotel || {})[kind] || {})[name]) * 100) / 100;
      if (!okNum(n)) throw new Error('Hotel ' + kind + ' ' + name + ': rate per kg must be a number above 0.');
      out.hotel[kind][name] = n;
    });
  });
  const imgs = src.images && typeof src.images === 'object' ? src.images : {};
  CATALOG_IMAGE_KEYS.forEach((k) => {
    const u = String(imgs[k] || '');
    if (u) {
      if (!/^https:\/\/[a-z0-9.-]+\/storage\/v1\/object\/public\/product-images\/[\w./-]+$/i.test(u)) throw new Error('Image link for ' + k + ' is not valid.');
      out.images[k] = u;
    }
  });
  out.custom = validateCustomList(src.custom);
  return out;
}

// Copies a (validated) catalog over the price tables in place.
function applyCatalog(cat) {
  let c;
  try { c = validateCatalog(cat); } catch (e) { console.error('catalog ignored:', e.message); return false; }
  Object.keys(c.products).forEach((name) => {
    Object.keys(c.products[name].sizes).forEach((sz) => {
      const r = c.products[name].sizes[sz];
      MRP[name][sz] = r.mrp;
      RETAILER_PRICE[name][sz] = r.retailer;
      DISTRIBUTOR_PRICE[name][sz] = r.distributor;
    });
  });
  Object.keys(RETAIL_PRODUCTS).forEach((key) => {            // website shop price = MRP of that pack
    const p = RETAIL_PRODUCTS[key];
    if (MRP[p.name] && MRP[p.name][p.weight]) p.price = MRP[p.name][p.weight];
  });
  ['Branded', 'Unbranded'].forEach((kind) => Object.assign(HOTEL_PRICE[kind], c.hotel[kind]));
  // products added by the admin: first drop the ones added last time (so a deleted / hidden product stops being orderable), then add the active ones
  _customApplied.forEach((a) => {
    a.names.forEach((n) => { delete MRP[n]; delete RETAILER_PRICE[n]; delete DISTRIBUTOR_PRICE[n]; delete LADI_META[n]; });
    a.keys.forEach((k) => { delete RETAIL_PRODUCTS[k]; });
  });
  _customApplied = [];
  c.custom.filter((x) => x.active).forEach((x) => {
    const keys = [], names = [];
    if (Object.keys(x.sizes).length) {
      names.push(x.name); MRP[x.name] = {}; RETAILER_PRICE[x.name] = {}; DISTRIBUTOR_PRICE[x.name] = {};
      Object.keys(x.sizes).forEach((sz) => {
        MRP[x.name][sz] = x.sizes[sz].mrp; RETAILER_PRICE[x.name][sz] = x.sizes[sz].retailer; DISTRIBUTOR_PRICE[x.name][sz] = x.sizes[sz].distributor;
        if (x.shop && SHOP_SIZES.includes(sz)) { const k = x.id + '_' + sz; RETAIL_PRODUCTS[k] = { name: x.name, price: x.sizes[sz].mrp, weight: sz }; keys.push(k); }
      });
    }
    x.ladi.forEach((l) => {                                    // each ladi pack is its own orderable product: "<name> Ladi Pouch (10)", size "1 ladi"
      const ln = ladiNameOf(x.name, l.pouch);
      names.push(ln); MRP[ln] = { [LADI_SINGLE_SIZE]: l.mrp }; RETAILER_PRICE[ln] = { [LADI_SINGLE_SIZE]: l.retailer }; DISTRIBUTOR_PRICE[ln] = { [LADI_SINGLE_SIZE]: l.distributor };
      LADI_META[ln] = { pouch: l.pouch, pouches: l.pouches, grams: Math.round(l.pouches * l.grams * 10) / 10 };
    });
    _customApplied.push({ names, keys });
  });
  return true;
}
let _customApplied = [];

let _lastRefresh = 0;
// Call at the start of any request that charges money. Cached for 20 s per serverless instance.
async function refreshPrices(admin) {
  if (!admin || Date.now() - _lastRefresh < 20000) return;
  try {
    const r = await admin.from('site_catalog').select('data').eq('id', 'main').maybeSingle();
    if (r.error) throw r.error;
    if (r.data && r.data.data) applyCatalog(r.data.data);
    _lastRefresh = Date.now();
  } catch (e) { console.error('refreshPrices:', e.message || e); }   // keep the last good prices; never block an order
}
function forceRefreshNext() { _lastRefresh = 0; }

module.exports = {
  RETAIL_PRODUCTS, deliveryChargeForGrams, computeRetailOrder,
  DISTRIBUTOR_PRICE, KIT_ITEMS, KIT_DELIVERY, isLocalDelivery, isRetailerAreaOpen, isHotelAreaOpen, tierPrice, computeKitOrder, computePartnerOrder, RETAILER_PRICE, HOTEL_PRICE,
  RETAILER_MIN_PIECES, MRP, LADI_META, LADI_POUCH_PRICES, ladiNameOf, CATALOG_IMAGE_KEYS, PACK_SIZES, SHOP_SIZES, CUSTOM_MAX, RESERVED_IDS, normName, defaultCatalog, validateCatalog, applyCatalog, refreshPrices, forceRefreshNext,
};
