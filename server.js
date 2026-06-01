const express = require('express');
const cors = require('cors');
const Razorpay = require('razorpay');
const nodemailer = require('nodemailer');
const twilio = require('twilio');
const admin = require('firebase-admin');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

// ─── FIREBASE INIT ───────────────────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ─── RAZORPAY INIT ───────────────────────────────────────────────
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// ─── NODEMAILER INIT ─────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,       // your Gmail address
    pass: process.env.GMAIL_APP_PASS,   // Gmail App Password (not your login password)
  },
});

// ─── TWILIO INIT ─────────────────────────────────────────────────
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

// ════════════════════════════════════════════════════════════════
//  ROUTE 1: Create Razorpay Order
// ════════════════════════════════════════════════════════════════
app.post('/api/create-order', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt } = req.body;
    const options = {
      amount: amount * 100, // paise
      currency,
      receipt: receipt || `ff_${Date.now()}`,
    };
    const order = await razorpay.orders.create(options);
    res.json({ success: true, order });
  } catch (err) {
    console.error('Razorpay create-order error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  ROUTE 2: Verify Payment + Save Order + Send Notifications
// ════════════════════════════════════════════════════════════════
app.post('/api/verify-payment', async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      orderData, // { name, email, phone, address, product, size, price, category }
    } = req.body;

    // 1. Verify signature
    const body = razorpay_order_id + '|' + razorpay_payment_id;
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Payment verification failed.' });
    }

    // 2. Save order to Firebase
    const orderRef = await db.collection('orders').add({
      ...orderData,
      razorpay_order_id,
      razorpay_payment_id,
      status: 'confirmed',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const orderId = 'FF-' + orderRef.id.slice(-6).toUpperCase();
    await orderRef.update({ orderId });

    // 3. Send Email
    await sendEmail(orderData, orderId);

    // 4. Send WhatsApp
    await sendWhatsApp(orderData, orderId);

    res.json({ success: true, orderId });
  } catch (err) {
    console.error('Verify payment error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  ROUTE 3: Get All Orders (Admin)
// ════════════════════════════════════════════════════════════════
app.get('/api/orders', async (req, res) => {
  try {
    const secret = req.headers['x-admin-secret'];
    if (secret !== process.env.ADMIN_SECRET) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const snapshot = await db.collection('orders')
      .orderBy('createdAt', 'desc').limit(100).get();
    const orders = [];
    snapshot.forEach(doc => orders.push({ id: doc.id, ...doc.data() }));
    res.json({ success: true, orders });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  HELPER: Send Email
// ════════════════════════════════════════════════════════════════
async function sendEmail(order, orderId) {
  const html = `
  <div style="font-family:monospace;background:#0a0a0a;color:#f0ede8;padding:40px;max-width:560px;margin:0 auto;">
    <h1 style="font-size:2rem;margin-bottom:4px;">Freaky Frank</h1>
    <p style="color:#555;font-size:0.7rem;letter-spacing:3px;text-transform:uppercase;margin-bottom:32px;">Order Confirmation</p>
    <div style="border:1px solid #222;padding:24px;margin-bottom:24px;">
      <p style="color:#8b0000;font-size:0.6rem;letter-spacing:3px;text-transform:uppercase;margin-bottom:16px;">Order Details</p>
      <table style="width:100%;border-collapse:collapse;">
        <tr><td style="color:#555;padding:6px 0;font-size:0.75rem;">Order ID</td><td style="color:#f0ede8;font-size:0.75rem;text-align:right;">${orderId}</td></tr>
        <tr><td style="color:#555;padding:6px 0;font-size:0.75rem;">Product</td><td style="color:#f0ede8;font-size:0.75rem;text-align:right;">${order.product}</td></tr>
        <tr><td style="color:#555;padding:6px 0;font-size:0.75rem;">Category</td><td style="color:#f0ede8;font-size:0.75rem;text-align:right;">${order.category}</td></tr>
        <tr><td style="color:#555;padding:6px 0;font-size:0.75rem;">Size</td><td style="color:#f0ede8;font-size:0.75rem;text-align:right;">${order.size}</td></tr>
        <tr><td style="color:#555;padding:6px 0;font-size:0.75rem;">Amount Paid</td><td style="color:#f0ede8;font-size:0.75rem;text-align:right;">₹${order.price}</td></tr>
      </table>
    </div>
    <div style="border:1px solid #222;padding:24px;margin-bottom:24px;">
      <p style="color:#8b0000;font-size:0.6rem;letter-spacing:3px;text-transform:uppercase;margin-bottom:16px;">Shipping To</p>
      <p style="color:#f0ede8;font-size:0.75rem;">${order.name}</p>
      <p style="color:#888;font-size:0.75rem;">${order.address}</p>
      <p style="color:#888;font-size:0.75rem;">${order.phone}</p>
    </div>
    <p style="color:#555;font-size:0.65rem;line-height:1.8;">Your order has been confirmed and will be dispatched within 2–3 business days. You will receive a shipping update once dispatched.</p>
    <p style="color:#333;font-size:0.6rem;margin-top:32px;">© 2026 Freaky Frank — Dark fashion for dark souls.</p>
  </div>`;

  await transporter.sendMail({
    from: `"Freaky Frank" <${process.env.GMAIL_USER}>`,
    to: order.email,
    subject: `Order Confirmed — ${orderId} | Freaky Frank`,
    html,
  });

  // Also notify yourself
  await transporter.sendMail({
    from: `"Freaky Frank Orders" <${process.env.GMAIL_USER}>`,
    to: process.env.GMAIL_USER,
    subject: `🛒 New Order ${orderId} — ${order.product}`,
    html: `<pre style="font-family:monospace">${JSON.stringify({ orderId, ...order }, null, 2)}</pre>`,
  });
}

// ════════════════════════════════════════════════════════════════
//  HELPER: Send WhatsApp via Twilio
// ════════════════════════════════════════════════════════════════
async function sendWhatsApp(order, orderId) {
  const phone = order.phone.replace(/[^0-9+]/g, '');
  const fullPhone = phone.startsWith('+') ? phone : '+91' + phone;

  const message = `✦ *Freaky Frank*\nOrder Confirmed!\n\n*Order ID:* ${orderId}\n*Product:* ${order.product}\n*Size:* ${order.size}\n*Amount:* ₹${order.price}\n\n*Shipping to:*\n${order.name}\n${order.address}\n\nYour order will be dispatched in 2–3 business days. Thank you! 🖤`;

  await twilioClient.messages.create({
    from: 'whatsapp:' + process.env.TWILIO_WHATSAPP_FROM, // e.g. whatsapp:+14155238886
    to: 'whatsapp:' + fullPhone,
    body: message,
  });
}

// ════════════════════════════════════════════════════════════════
app.get('/', (req, res) => res.json({ status: 'Freaky Frank backend running ✦' }));
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
