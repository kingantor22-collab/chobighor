// ছবিঘর সার্ভার: বিকাশ পেমেন্ট + ব্যাকগ্রাউন্ড মোছা
// চালাতে: npm install && node server.js  (নিচের environment variable গুলো সেট করে)
const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const {
  REMOVEBG_API_KEY, BKASH_USERNAME, BKASH_PASSWORD, BKASH_APP_KEY, BKASH_APP_SECRET,
  BASE_URL,                  // যেমন https://chobighor.onrender.com (শেষে / নেই)
  BKASH_LIVE = '0',          // আসল পেমেন্টের জন্য 1
  PRICE_TAKA = '25',         // প্রতি কেনায় কত টাকা
  CREDITS_PER_PURCHASE = '5' // ওই টাকায় কয়টা ছবির ব্যাকগ্রাউন্ড মোছা যাবে
} = process.env;

for (const [k, v] of Object.entries({ REMOVEBG_API_KEY, BKASH_USERNAME, BKASH_PASSWORD, BKASH_APP_KEY, BKASH_APP_SECRET, BASE_URL })) {
  if (!v) { console.error(`${k} সেট করা নেই।`); process.exit(1); }
}

const BKASH_BASE = BKASH_LIVE === '1'
  ? 'https://tokenized.pay.bka.sh/v1.2.0-beta/tokenized'
  : 'https://tokenized.sandbox.bka.sh/v1.2.0-beta/tokenized';

/* ---- ক্রেডিট সংরক্ষণ (ছোট শুরুর জন্য ফাইল; পরে ডাটাবেসে সরান) ---- */
const DB_FILE = path.join(__dirname, 'tokens.json');
let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
const saveDb = () => fs.writeFileSync(DB_FILE, JSON.stringify(db));
const pending = new Map(); // paymentID -> { amount }

/* ---- বিকাশ ---- */
let cached = { token: null, exp: 0 };
async function bkashToken() {
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const r = await fetch(`${BKASH_BASE}/checkout/token/grant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', username: BKASH_USERNAME, password: BKASH_PASSWORD },
    body: JSON.stringify({ app_key: BKASH_APP_KEY, app_secret: BKASH_APP_SECRET })
  });
  const d = await r.json();
  if (!d.id_token) throw new Error('bKash token ব্যর্থ: ' + JSON.stringify(d));
  cached = { token: d.id_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 60000 };
  return cached.token;
}
async function bkashPost(p, body) {
  const r = await fetch(`${BKASH_BASE}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', authorization: await bkashToken(), 'x-app-key': BKASH_APP_KEY },
    body: JSON.stringify(body)
  });
  return r.json();
}

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
app.use(express.static(path.join(__dirname, 'public')));

/* ধাপ ১: পেমেন্ট শুরু */
app.post('/api/pay/create', async (req, res) => {
  try {
    const d = await bkashPost('/checkout/create', {
      mode: '0011',
      payerReference: 'chobighor',
      callbackURL: `${BASE_URL}/api/pay/callback`,
      amount: String(PRICE_TAKA),
      currency: 'BDT',
      intent: 'sale',
      merchantInvoiceNumber: 'INV' + Date.now()
    });
    if (d.statusCode !== '0000' || !d.bkashURL) {
      console.error('create failed', d);
      return res.status(502).json({ error: 'পেমেন্ট শুরু করা যায়নি' });
    }
    pending.set(d.paymentID, { amount: Number(PRICE_TAKA) });
    res.json({ bkashURL: d.bkashURL });
  } catch (e) { console.error(e); res.status(500).json({ error: 'সার্ভারে সমস্যা' }); }
});

/* ধাপ ২: বিকাশ থেকে ফিরে এলে পেমেন্ট নিশ্চিত করা */
app.get('/api/pay/callback', async (req, res) => {
  const { paymentID, status } = req.query;
  if (status !== 'success' || !pending.has(paymentID)) return res.redirect('/?pay=failed');
  try {
    const d = await bkashPost('/checkout/execute', { paymentID });
    const order = pending.get(paymentID);
    const ok = d.statusCode === '0000' && d.transactionStatus === 'Completed' && Number(d.amount) === order.amount;
    if (!ok) { console.error('execute failed', d); return res.redirect('/?pay=failed'); }
    pending.delete(paymentID);
    const token = crypto.randomBytes(24).toString('hex');
    db[token] = { credits: Number(CREDITS_PER_PURCHASE), trxID: d.trxID, at: Date.now() };
    saveDb();
    res.redirect('/?token=' + token);
  } catch (e) { console.error(e); res.redirect('/?pay=failed'); }
});

/* ক্রেডিট দেখা */
app.get('/api/credits', (req, res) => {
  const u = db[req.get('x-pro-token')];
  res.json({ credits: u ? u.credits : 0 });
});

/* ব্যাকগ্রাউন্ড মোছা (শুধু ক্রেডিট থাকলে) */
app.post('/api/remove-bg', upload.single('image'), async (req, res) => {
  const u = db[req.get('x-pro-token')];
  if (!u) return res.status(401).json({ error: 'আগে পেমেন্ট করুন' });
  if (u.credits < 1) return res.status(402).json({ error: 'ক্রেডিট শেষ' });
  if (!req.file) return res.status(400).json({ error: 'ছবি পাওয়া যায়নি' });
  try {
    const form = new FormData();
    form.append('image_file', new Blob([req.file.buffer]), 'image.png');
    form.append('size', 'auto');
    const r = await fetch('https://api.remove.bg/v1.0/removebg', { method: 'POST', headers: { 'X-Api-Key': REMOVEBG_API_KEY }, body: form });
    if (!r.ok) { console.error('API error', r.status, await r.text()); return res.status(502).json({ error: 'এপিআই ব্যর্থ' }); }
    u.credits -= 1; saveDb(); // সফল হলে তবেই ক্রেডিট কাটে
    res.set({ 'Content-Type': 'image/png', 'x-credits-left': String(u.credits) });
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error(e); res.status(500).json({ error: 'সার্ভারে সমস্যা' }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`চালু: http://localhost:${PORT}`));
