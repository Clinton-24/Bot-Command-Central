import { pool } from "@workspace/db";
import { logger } from "./logger";

/**
 * Startup migrations — idempotent.
 * Ensures payment_tx_hash and core tables exist on every boot.
 */
export async function runMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    logger.info("Running startup migrations...");

    await client.query(`
      CREATE TABLE IF NOT EXISTS tier_subscriptions (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        tier TEXT NOT NULL,
        amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
        coin TEXT NOT NULL DEFAULT 'UNKNOWN',
        address TEXT NOT NULL DEFAULT '',
        reference TEXT NOT NULL,
        invoice_id INTEGER,
        payment_tx_hash TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        claimed_at TIMESTAMP,
        confirmed_at TIMESTAMP,
        starts_at TIMESTAMP,
        expires_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS coin TEXT;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS address TEXT;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS reference TEXT;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS starts_at TIMESTAMP;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS invoice_id INTEGER;
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS amount NUMERIC(10, 2);
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
      ALTER TABLE tier_subscriptions ADD COLUMN IF NOT EXISTS payment_tx_hash TEXT;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS payment_settings (
        id SERIAL PRIMARY KEY,
        owner_id BIGINT NOT NULL UNIQUE,
        bnb_address TEXT,
        trc20_address TEXT,
        btc_address TEXT,
        eth_address TEXT,
        bnb_xpub TEXT,
        address_index INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS access (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL UNIQUE,
        username TEXT,
        first_name TEXT,
        tier TEXT NOT NULL DEFAULT 'free',
        is_approved BOOLEAN NOT NULL DEFAULT FALSE,
        is_pending BOOLEAN NOT NULL DEFAULT FALSE,
        request_message TEXT,
        approved_at TIMESTAMP,
        approved_by BIGINT,
        expires_at TIMESTAMP,
        blocked_at TIMESTAMP,
        blocked_reason TEXT,
        invite_code TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMP,
        total_messages INTEGER DEFAULT 0
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS crescent_quota_credits (
        user_id BIGINT PRIMARY KEY,
        credits INTEGER NOT NULL DEFAULT 0,
        daily_date TEXT,
        daily_used INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS bot_kv (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      ALTER TABLE access ADD COLUMN IF NOT EXISTS protocols TEXT;
    `);

    logger.info("Startup migrations completed");
  } catch (err) {
    logger.error({ err }, "Startup migrations failed");
    throw err;
  } finally {
    client.release();
  }
}
