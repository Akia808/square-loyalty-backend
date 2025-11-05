// server.js
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import axios from 'axios';

const app = express();

// Allow your Expo dev app to call this server
app.use(cors({ origin: '*' })); // tighten later (e.g., to your domain)
app.use(express.json());

const SQUARE_ACCESS_TOKEN = process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_API = 'https://connect.squareup.com/v2';

// axios instance for Square with auth header
const sq = axios.create({
  baseURL: SQUARE_API,
  headers: {
    Authorization: `Bearer ${SQUARE_ACCESS_TOKEN}`,
    'Content-Type': 'application/json',
  },
});

// Simple health check
app.get('/health', (_req, res) => res.json({ ok: true }));

// === Issue a reward to a loyalty account ===
app.post('/loyalty/rewards/create', async (req, res) => {
  try {
    const { accountId, rewardTierId } = req.body;
    if (!accountId || !rewardTierId) {
      return res.status(400).json({ error: 'Missing accountId or rewardTierId' });
    }

    const body = {
      reward: {
        loyalty_account_id: accountId,
        reward_tier_id: rewardTierId,
      },
      idempotency_key: `${accountId}-${rewardTierId}-${Date.now()}`,
    };

    const response = await sq.post('/loyalty/rewards', body);
    res.json({ reward: response.data.reward });
  } catch (err) {
    console.error('Error creating reward:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to create reward' });
  }
});
// === Fetch reward tiers and progress ===
app.post('/loyalty/profile', async (req, res) => {
  try {
    const { customerId } = req.body;
    if (!customerId) {
      return res.status(400).json({ error: 'Missing customerId' });
    }

    // Get loyalty account data
    const loyaltyResp = await sq.post('/loyalty/accounts/search', {
      query: { customer_ids: [customerId] },
    });

    const account = loyaltyResp.data?.loyalty_accounts?.[0];
    if (!account) return res.json({ points: 0, nextReward: null, rewards: [] });

    // Fetch reward tiers
    const tiersResp = await sq.get('/loyalty/programs');
    const tiers = tiersResp.data?.programs?.[0]?.reward_tiers || [];

    // Match available rewards vs points
    const points = account.balance || 0;
    const nextReward = tiers.find(t => t.points > points) || null;

    res.json({
      points,
      nextReward: nextReward ? {
        name: nextReward.name,
        pointsNeeded: nextReward.points - points,
      } : null,
      rewards: account.rewards || [],
    });
  } catch (err) {
    console.error('Profile error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch profile data' });
  }
});

// POST /loyalty/lookup
// Body: { phone?: string, email?: string }
// 1) Find Square customer by phone or email
// 2) Find loyalty account(s) for that customer
// 3) Return total points (or 0 if no account)
app.post('/loyalty/lookup', async (req, res) => {
  try {
    const { phone, email } = req.body || {};
    if (!phone && !email) {
      return res.status(400).json({ error: 'Missing phone or email' });
    }

    // 1) Search customer
    const searchPayload = {
      query: {
        filter: {
          ...(phone ? { phone_number: { exact: phone } } : {}),
          ...(email ? { email_address: { exact: email } } : {}),
        },
      },
      limit: 1,
    };

    const customerResp = await sq.post('/customers/search', searchPayload);
    const customer = customerResp.data?.customers?.[0];
    if (!customer?.id) {
      return res.json({ points: 0, foundCustomer: false });
    }

    // 2) Find loyalty account(s) for that customer
    const loyaltyResp = await sq.post('/loyalty/accounts/search', { query: { customer_ids: [customer.id] } });
    const accounts = loyaltyResp.data?.loyalty_accounts || [];
    const totalPoints = accounts.reduce((sum, a) => sum + (a?.balance || 0), 0);

    // 3) Return points
    return res.json({
      foundCustomer: true,
      customerId: customer.id,
      points: totalPoints,
    });
  } catch (err) {
    console.error(err?.response?.data || err.message);
    return res.status(500).json({ error: 'Lookup failed', detail: err?.response?.data || err.message });
  }
});
// === Fetch all available reward tiers from Square ===
app.get('/loyalty/rewards', async (req, res) => {
  try {
    const response = await sq.get('/loyalty/programs'); // Get loyalty programs
    const program = response.data.loyalty_programs?.[0];

    if (!program) {
      return res.status(404).json({ error: 'No loyalty program found' });
    }

    // Return all reward tiers
    res.json({ rewards: program.reward_tiers });
  } catch (err) {
    console.error('Error fetching rewards:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch rewards' });
  }
});

// === Get all available reward tiers ===
// === Get full customer profile ===
app.post('/loyalty/profile', async (req, res) => {
  try {
    const { phone, email } = req.body || {};
    if (!phone && !email) {
      return res.status(400).json({ error: 'Missing phone or email' });
    }

    // 1) Search for the customer
    const searchPayload = {
      query: {
        filter: {
          ...(phone ? { phone_number: { exact: phone } } : {}),
          ...(email ? { email_address: { exact: email } } : {}),
        },
      },
      limit: 1,
    };

    const customerResp = await sq.post('/customers/search', searchPayload);
    const customer = customerResp.data?.customers?.[0];
    if (!customer?.id) return res.json({ foundCustomer: false });

    // 2) Fetch loyalty account
    const loyaltyResp = await sq.post('/loyalty/accounts/search', {
      query: { customer_ids: [customer.id] },
    });
    const account = loyaltyResp.data?.loyalty_accounts?.[0];
    if (!account) return res.json({ foundCustomer: true, totalPoints: 0 });

    // 3) Fetch reward tiers
    const tiersResp = await sq.get('/loyalty/programs');
    const tiers = tiersResp.data?.programs?.[0]?.reward_tiers ?? [];

    // 4) Calculate total points and next reward
    const totalPoints = account.balance || 0;
    const nextTier = tiers.find(t => t.points > totalPoints);

    // 5) Return full profile
    res.json({
      foundCustomer: true,
      customerId: customer.id,
      totalPoints,
      nextReward: nextTier
        ? { name: nextTier.name, pointsNeeded: nextTier.points - totalPoints }
        : null,
      availableRewards: tiers.filter(t => t.points <= totalPoints),
    });
  } catch (err) {
    console.error('Profile lookup failed:', err.response?.data || err.message);
    res.status(500).json({
      error: 'Failed to load profile',
      detail: err.response?.data || err.message,
    });
  }
});


const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
