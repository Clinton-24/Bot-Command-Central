import { pool } from "@workspace/db";
import { logger } from "./logger";

/**
 * Runs on every startup — ensures all required tables exist.
 * Idempotent: safe to run repeatedly.
 */
export async function runMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id BIGINT PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        language_code TEXT,
        is_bot BOOLEAN DEFAULT FALSE,
        is_premium BOOLEAN DEFAULT FALSE,
        is_owner BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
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

    logger.info("Startup migrations completed (minimal restore + payment_tx_hash)");
  } catch (err) {
    logger.error({ err }, "Startup migrations failed");
    throw err;
  } finally {
    client.release();
  }
}
