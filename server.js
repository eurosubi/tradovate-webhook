const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

// ============================================================
// CONFIG — fill these in with your real credentials
// ============================================================
const CONFIG = {
  username: 'YOUR_TRADOVATE_USERNAME',
  password: 'YOUR_TRADOVATE_PASSWORD',
  // Default SL/TP in ticks if indicator doesn't send them
  defaultSL: 20,   // ticks below/above entry
  defaultTP1: 40,  // ticks
  defaultTP2: 80,  // ticks
  tickSize: 0.25,  // MNQ tick size
};

// Tradovate API URLs
const LIVE_URL = 'https://live.tradovateapi.com/v1';
const DEMO_URL = 'https://demo.tradovateapi.com/v1';
const API_URL = LIVE_URL; // Change to DEMO_URL for testing

let accessToken = null;
let tokenExpiry = null;

// ============================================================
// AUTH — login and get token
// ============================================================
async function getAccessToken() {
  // Return cached token if still valid
  if (accessToken && tokenExpiry && Date.now() < tokenExpiry) {
    return accessToken;
  }

  console.log('🔐 Logging into Tradovate...');
  const res = await axios.post(`${API_URL}/auth/accesstokenrequest`, {
    name: CONFIG.username,
    password: CONFIG.password,
    appId: 'TradingView-Webhook',
    appVersion: '1.0',
    cid: 0,
    sec: '',
  });

  if (res.data['p-ticket']) {
    throw new Error('2FA required — check Tradovate app');
  }

  accessToken = res.data.accessToken;
  tokenExpiry = Date.now() + 75 * 60 * 1000; // 75 min
  console.log('✅ Logged into Tradovate');
  return accessToken;
}

// ============================================================
// GET ACCOUNT ID
// ============================================================
async function getAccountId(token) {
  const res = await axios.get(`${API_URL}/account/list`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const account = res.data[0];
  console.log(`📋 Account: ${account.name} (ID: ${account.id})`);
  return account.id;
}

// ============================================================
// GET CONTRACT ID FOR SYMBOL
// ============================================================
async function getContractId(token, symbol) {
  const res = await axios.get(`${API_URL}/contract/find?name=${symbol}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  console.log(`📦 Contract: ${res.data.name} (ID: ${res.data.id})`);
  return res.data.id;
}

// ============================================================
// PLACE ORDER
// ============================================================
async function placeOrder(token, accountId, contractId, action, quantity, orderType, price = null) {
  const order = {
    accountId,
    contractId,
    action: action.charAt(0).toUpperCase() + action.slice(1).toLowerCase(), // Buy or Sell
    orderQty: quantity,
    orderType: orderType === 'market' ? 'Market' : 'Limit',
  };

  if (orderType === 'limit' && price) {
    order.price = price;
  }

  const res = await axios.post(`${API_URL}/order/placeorder`, order, {
    headers: { Authorization: `Bearer ${token}` },
  });

  console.log(`📤 Order placed: ${JSON.stringify(res.data)}`);
  return res.data;
}

// ============================================================
// PLACE BRACKET (SL + TP)
// ============================================================
async function placeBracket(token, accountId, contractId, action, quantity, orderType, entry, sl, tp1, tp2) {
  const isLong = action.toLowerCase() === 'buy';
  const tick = CONFIG.tickSize;

  // Calculate SL/TP from indicator values or use defaults
  const slPrice = sl || (isLong ? entry - CONFIG.defaultSL * tick : entry + CONFIG.defaultSL * tick);
  const tp1Price = tp1 || (isLong ? entry + CONFIG.defaultTP1 * tick : entry - CONFIG.defaultTP1 * tick);
  const tp2Price = tp2 || (isLong ? entry + CONFIG.defaultTP2 * tick : entry - CONFIG.defaultTP2 * tick);

  const bracket = {
    accountId,
    contractId,
    action: isLong ? 'Buy' : 'Sell',
    orderQty: quantity,
    orderType: orderType === 'market' ? 'Market' : 'Limit',
    bracket1: {
      action: isLong ? 'Sell' : 'Buy',
      orderType: 'Stop',
      stopPrice: slPrice,
      orderQty: quantity,
    },
    bracket2: {
      action: isLong ? 'Sell' : 'Buy',
      orderType: 'Limit',
      price: tp1Price,
      orderQty: Math.ceil(quantity / 2), // half at TP1
    },
  };

  if (orderType === 'limit' && entry) {
    bracket.price = entry;
  }

  console.log(`🎯 Bracket order: SL=${slPrice} TP1=${tp1Price} TP2=${tp2Price}`);

  const res = await axios.post(`${API_URL}/order/placeoso`, bracket, {
    headers: { Authorization: `Bearer ${token}` },
  });

  // Place TP2 as separate order for remaining quantity
  if (tp2Price && quantity > 1) {
    await axios.post(`${API_URL}/order/placeorder`, {
      accountId,
      contractId,
      action: isLong ? 'Sell' : 'Buy',
      orderQty: Math.floor(quantity / 2),
      orderType: 'Limit',
      price: tp2Price,
    }, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  return res.data;
}

// ============================================================
// WEBHOOK ENDPOINT — TradingView sends alerts here
// ============================================================
app.post('/webhook', async (req, res) => {
  console.log('\n📨 Alert received:', JSON.stringify(req.body));

  try {
    const {
      action,
      symbol,
      volume = 1,
      orderType = 'market',
      entry,
      sl,
      tp,
      tp2,
      signal_id,
    } = req.body;

    // Validate required fields
    if (!action || !symbol) {
      return res.status(400).json({ error: 'Missing action or symbol' });
    }

    console.log(`⚡ Signal: ${action.toUpperCase()} ${volume} ${symbol}`);

    // Auth
    const token = await getAccessToken();
    const accountId = await getAccountId(token);
    const contractId = await getContractId(token, symbol);

    let result;

    // Place order with or without bracket
    if (sl || tp) {
      result = await placeBracket(token, accountId, contractId, action, volume, orderType, entry, sl, tp, tp2);
    } else {
      result = await placeOrder(token, accountId, contractId, action, volume, orderType, entry);
    }

    console.log('✅ Trade executed successfully');
    res.json({ success: true, signal_id, result });

  } catch (err) {
    console.error('❌ Error:', err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data || err.message });
  }
});

// ============================================================
// HEALTH CHECK
// ============================================================
app.get('/', (req, res) => {
  res.json({
    status: '🟢 Server running',
    message: 'TradingView → Tradovate webhook server',
    endpoint: 'POST /webhook',
  });
});

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📡 Webhook URL: https://YOUR-RAILWAY-URL.railway.app/webhook`);
});
