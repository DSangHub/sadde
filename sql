-- Hosts, Guests, and Verified Religious Organizations
CREATE TABLE accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  phone TEXT,
  role TEXT CHECK (role IN ('host', 'guest', 'religious_org', 'sweet_shop')),
  display_name TEXT NOT NULL,
  hashtag_or_mohr TEXT UNIQUE, -- e.g. #SimranWedsAman or #GurudwaraLudhiana
  is_verified BOOLEAN DEFAULT false, -- Required for Mandirs, Gurudwaras, Mosques, Churches
  verification_doc_url TEXT,
  stripe_connect_id TEXT,
  razorpay_linked_account_id TEXT,
  upi_id TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Transactions with Fee Split & 5-Day Fraud Hold
CREATE TABLE gifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id UUID REFERENCES accounts(id) NOT NULL,
  sender_name TEXT,
  sender_email TEXT,
  occasion_type TEXT CHECK (occasion_type IN ('celebration', 'religious', 'religious_org', 'custom')),
  holy_day TEXT,
  card_message TEXT,
  currency TEXT CHECK (currency IN ('INR', 'USD')) NOT NULL,
  gross_amount NUMERIC(10,2) NOT NULL,
  platform_fee_rate NUMERIC(4,2) NOT NULL, -- 2.00 for celebrations, 1.00 for religious
  platform_fee_amount NUMERIC(10,2) NOT NULL,
  net_payout_amount NUMERIC(10,2) NOT NULL,
  provider TEXT CHECK (provider IN ('stripe', 'razorpay', 'phonepe', 'paytm')) NOT NULL,
  provider_txn_id TEXT,
  status TEXT CHECK (status IN ('pending', 'held', 'released', 'refunded', 'failed')) DEFAULT 'pending',
  release_at TIMESTAMPTZ, -- NOW() + INTERVAL '5 days' once payment succeeds
  created_at TIMESTAMPTZ DEFAULT now()
);
