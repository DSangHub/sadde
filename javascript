import express from 'express';
import crypto from 'crypto';
import Stripe from 'stripe';
import Razorpay from 'razorpay';
import PaytmChecksum from 'paytmchecksum';
import { createClient } from '@supabase/supabase-js';

const app = express();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// Helper: Calculate Sadde Fee (1% for religious, 2% for celebrations)
function calculateFees(amount, occasionType) {
  const isReligious = occasionType === 'religious' || occasionType === 'religious_org';
  const feeRate = isReligious ? 0.01 : 0.02;
  const platformFee = Number((amount * feeRate).toFixed(2));
  const netPayout = Number((amount - platformFee).toFixed(2));
  return { feeRate: feeRate * 100, platformFee, netPayout };
}

// Helper: Mark Gift as Paid & Start 5-Day Fraud Hold
async function startFraudHold(giftId, providerTxnId) {
  const releaseDate = new Date();
  releaseDate.setDate(releaseDate.getDate() + 5); // 5-day hold

  await supabase
    .from('gifts')
    .update({
      status: 'held',
      provider_txn_id: providerTxnId,
      release_at: releaseDate.toISOString(),
    })
    .eq('id', giftId);
}

// Use raw body for Stripe webhook BEFORE express.json()
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    await startFraudHold(session.metadata.giftId, session.payment_intent);
  }
  res.json({ received: true });
});

app.use(express.json());

// ==========================================
// UNIFIED CHECKOUT ENDPOINT
// POST /api/gifts/create-payment
// ==========================================
app.post('/api/gifts/create-payment', async (req, res) => {
  try {
    const {
      recipientId,
      senderName,
      senderEmail,
      occasionType,
      holyDay,
      cardMessage,
      currency, // 'INR' or 'USD'
      amount,
      provider, // 'stripe' | 'razorpay' | 'phonepe' | 'paytm'
    } = req.body;

    // Verify recipient exists (and is verified if religious_org)
    const { data: recipient } = await supabase
      .from('accounts')
      .select('*')
      .eq('id', recipientId)
      .single();

    if (!recipient) return res.status(404).json({ error: 'Recipient not found' });
    if (recipient.role === 'religious_org' && !recipient.is_verified) {
      return res.status(403).json({ error: 'Religious organization pending verification' });
    }

    const { feeRate, platformFee, netPayout } = calculateFees(amount, occasionType);

    // 1. Save pending gift record in DB
    const { data: gift, error: dbError } = await supabase
      .from('gifts')
      .insert({
        recipient_id: recipientId,
        sender_name: senderName,
        sender_email: senderEmail,
        occasion_type: occasionType,
        holy_day: holyDay,
        card_message: cardMessage,
        currency,
        gross_amount: amount,
        platform_fee_rate: feeRate,
        platform_fee_amount: platformFee,
        net_payout_amount: netPayout,
        provider,
        status: 'pending',
      })
      .select()
      .single();

    if (dbError) throw dbError;

    // 2. Route to the selected Payment Provider
    if (provider === 'stripe') {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: senderEmail,
        metadata: { giftId: gift.id },
        line_items: [
          {
            price_data: {
              currency: currency.toLowerCase(),
              product_data: {
                name: `Sadde Gift for ${recipient.display_name}`,
                description: cardMessage || `${occasionType} gift`,
              },
              unit_amount: Math.round(amount * 100), // cents or paise
            },
            quantity: 1,
          },
        ],
        success_url: `${process.env.APP_URL}/success?gift=${gift.id}`,
        cancel_url: `${process.env.APP_URL}/cancel`,
      });
      return res.json({ giftId: gift.id, checkoutUrl: session.url });
    }

    if (provider === 'razorpay') {
      const order = await razorpay.orders.create({
        amount: Math.round(amount * 100), // paise
        currency: 'INR',
        receipt: gift.id,
        notes: { giftId: gift.id, recipientId },
      });
      return res.json({
        giftId: gift.id,
        orderId: order.id,
        keyId: process.env.RAZORPAY_KEY_ID,
        amount: order.amount,
      });
    }

    if (provider === 'phonepe') {
      const payload = {
        merchantId: process.env.PHONEPE_MERCHANT_ID,
        merchantTransactionId: gift.id,
        merchantUserId: senderEmail || 'guest',
        amount: Math.round(amount * 100), // paise
        redirectUrl: `${process.env.APP_URL}/success?gift=${gift.id}`,
        redirectMode: 'REDIRECT',
        callbackUrl: `${process.env.APP_URL}/webhooks/phonepe`,
        paymentInstrument: { type: 'PAY_PAGE' },
      };

      const base64Payload = Buffer.from(JSON.stringify(payload)).toString('base64');
      const stringToHash = base64Payload + '/pg/v1/pay' + process.env.PHONEPE_SALT_KEY;
      const sha256 = crypto.createHash('sha256').update(stringToHash).digest('hex');
      const xVerify = `${sha256}###${process.env.PHONEPE_SALT_INDEX}`;

      const ppRes = await fetch(`${process.env.PHONEPE_BASE_URL}/pg/v1/pay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VERIFY': xVerify,
        },
        body: JSON.stringify({ request: base64Payload }),
      });
      const ppData = await ppRes.json();
      return res.json({
        giftId: gift.id,
        checkoutUrl: ppData.data?.instrumentResponse?.redirectInfo?.url,
      });
    }

    if (provider === 'paytm') {
      const paytmParams = {
        body: {
          requestType: 'Payment',
          mid: process.env.PAYTM_MID,
          websiteName: 'DEFAULT',
          orderId: gift.id,
          callbackUrl: `${process.env.APP_URL}/webhooks/paytm`,
          txnAmount: { value: amount.toFixed(2), currency: 'INR' },
          userInfo: { custId: senderEmail || 'GUEST' },
        },
      };

      const checksum = await PaytmChecksum.generateSignature(
        JSON.stringify(paytmParams.body),
        process.env.PAYTM_MERCHANT_KEY
      );
      paytmParams.head = { signature: checksum };

      const ptRes = await fetch(
        `https://securegw.paytm.in/theia/api/v1/initiateTransaction?mid=${process.env.PAYTM_MID}&orderId=${gift.id}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(paytmParams),
        }
      );
      const ptData = await ptRes.json();
      return res.json({
        giftId: gift.id,
        txnToken: ptData.body?.txnToken,
        orderId: gift.id,
        mid: process.env.PAYTM_MID,
      });
    }

    res.status(400).json({ error: 'Unsupported payment provider' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// WEBHOOKS (Start 5-Day Hold After Verification)
// ==========================================

app.post('/webhooks/razorpay', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(JSON.stringify(req.body))
    .digest('hex');

  if (signature !== expected) return res.status(400).send('Invalid signature');

  if (req.body.event === 'payment.captured') {
    const payment = req.body.payload.payment.entity;
    await startFraudHold(payment.notes.giftId, payment.id);
  }
  res.json({ status: 'ok' });
});

app.post('/webhooks/phonepe', async (req, res) => {
  const { response } = req.body;
  const decoded = JSON.parse(Buffer.from(response, 'base64').toString('utf8'));
  if (decoded.success && decoded.code === 'PAYMENT_SUCCESS') {
    await startFraudHold(decoded.data.merchantTransactionId, decoded.data.transactionId);
  }
  res.json({ status: 'ok' });
});

app.post('/webhooks/paytm', async (req, res) => {
  const { ORDERID, TXNID, STATUS, CHECKSUMHASH } = req.body;
  const isValid = PaytmChecksum.verifySignature(
    req.body,
    process.env.PAYTM_MERCHANT_KEY,
    CHECKSUMHASH
  );
  if (isValid && STATUS === 'TXN_SUCCESS') {
    await startFraudHold(ORDERID, TXNID);
  }
  res.json({ status: 'ok' });
});

app.listen(process.env.PORT || 4000, () => {
  console.log('Sadde payment backend running');
});
export async function releaseMaturedPayouts() {
  const { data: maturedGifts } = await supabase
    .from('gifts')
    .select('*, accounts(stripe_connect_id, razorpay_linked_account_id, upi_id)')
    .eq('status', 'held')
    .lte('release_at', new Date().toISOString());

  for (const gift of maturedGifts || []) {
    try {
      if (gift.provider === 'stripe' && gift.accounts.stripe_connect_id) {
        await stripe.transfers.create({
          amount: Math.round(gift.net_payout_amount * 100),
          currency: gift.currency.toLowerCase(),
          destination: gift.accounts.stripe_connect_id,
          transfer_group: gift.id,
        });
      }
      // For Razorpay Route / RazorpayX payouts to INR bank/UPI accounts,
      // trigger transfer here using gift.accounts.razorpay_linked_account_id

      await supabase.from('gifts').update({ status: 'released' }).eq('id', gift.id);
    } catch (err) {
      console.error(`Payout failed for gift ${gift.id}:`, err);
    }
  }
}
