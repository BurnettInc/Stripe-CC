/**
 * Disconnect-resilience suite (2026-11-29 incident).
 *
 * On 2026-11-29 one stale web-connect account id failed an account-link
 * create, the failure path called clearStripeConnection, and because
 * resolveMerchant() picks "the most recently updated connection" each retry
 * walked to the next merchant and cleared that one too: every merchant
 * disconnected=1, the stripe_connections mirror empty, and — since the
 * invoice-sync pass required that mirror row to select a merchant — the whole
 * pull became a no-op for five days while the paying merchant's token pair sat
 * there perfectly valid.
 *
 * This suite pins the three fixes:
 *   (1) clearStripeConnection never deletes the legacy mirror / never sets
 *       disconnected=1 for a merchant whose credentials live in oauth_tokens
 *       (a marketplace install), and still clears a pure web-connect merchant;
 *   (2) the invoice-sync pass selects a marketplace merchant from its
 *       oauth_tokens row even when the mirror row is gone;
 *   (3) a merchant flagged disconnected whose live token is fresh is retried
 *       and has the stale flag cleared by a successful pull, while a stale
 *       (older than a day) token is left alone so a genuinely dead merchant
 *       does not get retried forever.
 *
 * Run: bun run test-disconnect-resilience.ts
 */
import { Database } from "bun:sqlite";

const DB_PATH = process.env.TEST_DB_PATH || "/tmp/cc-disconnect-test.db";
const STRIPE_STUB_PORT = 3198;

process.env.DB_PATH = DB_PATH;
process.env.STRIPE_API_BASE = `http://localhost:${STRIPE_STUB_PORT}/v1`;
process.env.STRIPE_SECRET_KEY = "sk_test_stub";
delete process.env.RESEND_API_KEY;
delete process.env.SENDGRID_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.TOKEN_ENCRYPTION_KEY; // plaintext at rest → seeded tokens readable
process.env.FROM_EMAIL = "test@example.com";

try {
  require("node:fs").unlinkSync(DB_PATH);
} catch {
  /* fresh DB */
}

const { getDb } = await import("./src/db");
const auth = await import("./src/middleware/auth");
const sched = await import("./src/pipeline/scheduler");

const db: Database = getDb();

let failures = 0;
const checks: string[] = [];
function check(label: string, cond: boolean, detail = ""): void {
  checks.push(label);
  if (cond) console.log(`PASS  ${label}`);
  else {
    failures++;
    console.log(`FAIL  ${label}  ${detail}`);
  }
}

const stubState: { invoiceSets: Record<string, unknown[]> } = { invoiceSets: {} };
const stub = Bun.serve({
  port: STRIPE_STUB_PORT,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/v1/invoices" && req.method === "GET") {
      const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/, "");
      return Response.json({ data: stubState.invoiceSets[token] ?? [], has_more: false });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
});

const DAY = 86400;
function openInvoice(id: string, dueSec: number, amountCents = 10000): Record<string, unknown> {
  return {
    id, status: "open", due_date: dueSec, created: dueSec - 5 * DAY, amount_due: amountCents,
    amount_paid: 0, currency: "usd", customer_name: `Customer ${id}`, customer_email: `cust-${id}@example.com`,
  };
}
const nowSec = () => Math.floor(Date.now() / 1000);

function seedMerchant(accountId: string, disconnected = 0): number {
  const info = db.run(
    `INSERT INTO merchants (stripe_account_id, email, trust_mode, disconnected)
     VALUES (?, ?, 'draft', ?)`,
    [accountId, `${accountId}@example.com`, disconnected]
  );
  return Number(info.lastInsertRowid);
}
function seedMirror(merchantId: number, accountId: string, token: string): void {
  db.run(
    `INSERT INTO stripe_connections (id, merchant_id, access_token, refresh_token, stripe_publishable_key)
     VALUES (?, ?, ?, ?, '')`,
    [accountId, merchantId, token, `rt_${merchantId}`]
  );
}
/** Seed an oauth_tokens pair. `tokenAgeHours` back-dates updated_at. */
function seedTokens(merchantId: number, accountId: string, token: string, tokenAgeHours = 0): void {
  db.run(
    `INSERT INTO oauth_tokens (stripe_user_id, merchant_id, access_token, refresh_token, stripe_publishable_key, livemode, link_type, expires_at, updated_at)
     VALUES (?, ?, ?, ?, 'pk_test', 1, 'live', datetime('now', '+1 hour'), datetime('now', ?))`,
    [accountId, merchantId, token, `rt_${merchantId}`, `-${tokenAgeHours} hours`]
  );
}
function mirrorRows(merchantId: number): number {
  return (db.query("SELECT COUNT(*) AS n FROM stripe_connections WHERE merchant_id=?").get(merchantId) as { n: number }).n;
}
function disconnectedFlag(merchantId: number): number {
  return (db.query("SELECT disconnected FROM merchants WHERE id=?").get(merchantId) as { disconnected: number }).disconnected;
}

// ════════════════════════════════════════════════════════════════════════
// (1) clearStripeConnection must not destroy a marketplace install
// ════════════════════════════════════════════════════════════════════════
{
  // Marketplace merchant: authoritative pair in oauth_tokens + legacy mirror.
  const m = seedMerchant("acct_mp");
  seedTokens(m, "acct_mp", "rk_mp");
  seedMirror(m, "acct_mp", "rk_mp");

  const cleared = auth.clearStripeConnection(db, m);
  check("(1) clearStripeConnection refuses a marketplace install", cleared === false, `returned ${cleared}`);
  check("(1) its legacy mirror row survives", mirrorRows(m) === 1, `rows=${mirrorRows(m)}`);
  check("(1) it is NOT flagged disconnected", disconnectedFlag(m) === 0, `flag=${disconnectedFlag(m)}`);

  // Pure web-connect merchant: the mirror IS the credential.
  const w = seedMerchant("acct_web");
  seedMirror(w, "acct_web", "rk_web");
  const clearedW = auth.clearStripeConnection(db, w);
  check("(1) clearStripeConnection still clears a pure web-connect merchant", clearedW === true, `returned ${clearedW}`);
  check("(1) its mirror row is gone", mirrorRows(w) === 0, `rows=${mirrorRows(w)}`);
  check("(1) it IS flagged disconnected", disconnectedFlag(w) === 1, `flag=${disconnectedFlag(w)}`);
}

// ════════════════════════════════════════════════════════════════════════
// (2) the sync pass selects a merchant from oauth_tokens with no mirror row
// ════════════════════════════════════════════════════════════════════════
{
  const m = seedMerchant("acct_nomirror");
  seedTokens(m, "acct_nomirror", "rk_nomirror");
  stubState.invoiceSets["rk_nomirror"] = [openInvoice("in_nomirror", nowSec() - 3 * DAY)];

  const r = await sched.runInvoiceSyncPass(db, { now: () => new Date(), log: () => {} });
  check("(2) an empty mirror no longer gates the pull", r.merchants >= 1, `merchants=${r.merchants}`);
  check("(2) its invoices were pulled", r.invoicesUpserted >= 1, `upserted=${r.invoicesUpserted}`);
  const inv = db.query("SELECT id FROM invoices WHERE stripe_invoice_id='in_nomirror'").get();
  check("(2) the invoice is stored locally", !!inv, JSON.stringify(inv));
}

// ════════════════════════════════════════════════════════════════════════
// (3) a fresh-token merchant flagged disconnected heals itself
// ════════════════════════════════════════════════════════════════════════
{
  const m = seedMerchant("acct_stale", 1);
  seedTokens(m, "acct_stale", "rk_stale", 2); // refreshed 2h ago, no mirror row
  stubState.invoiceSets["rk_stale"] = [openInvoice("in_stale", nowSec() - 2 * DAY)];

  const r = await sched.runInvoiceSyncPass(db, { now: () => new Date(), log: () => {} });
  check("(3) a false disconnect is retried and healed", r.reconnected.includes(String(m)), JSON.stringify(r.reconnected));
  check("(3) the stale flag is cleared", disconnectedFlag(m) === 0, `flag=${disconnectedFlag(m)}`);
}

// ════════════════════════════════════════════════════════════════════════
// (4) an OLD token on a disconnected merchant is not retried forever
// ════════════════════════════════════════════════════════════════════════
{
  const m = seedMerchant("acct_dead", 1);
  seedTokens(m, "acct_dead", "rk_dead", 72); // refreshed 3 days ago — not the false-disconnect signature

  const r = await sched.runInvoiceSyncPass(db, { now: () => new Date(), log: () => {} });
  check("(4) a genuinely dead merchant is not re-attempted", !r.reconnected.includes(String(m)), JSON.stringify(r.reconnected));
  check("(4) its disconnected flag is left alone", disconnectedFlag(m) === 1, `flag=${disconnectedFlag(m)}`);
}

stub.stop(true);

const passed = checks.length - failures;
console.log("\n═══════════════════════════════════════════════");
console.log(`  RESULTS: ${passed} passed, ${failures} failed`);
console.log("═══════════════════════════════════════════════");
process.exit(failures === 0 ? 0 : 1);
