/**
 * Recover — reference backend (NOT used by the GitHub Pages demo)
 *
 * Shows how the same diagnosis → decision → action policy in index.html
 * would run for real against Razorpay's test-mode APIs.
 *
 * Run:
 *   npm install express razorpay
 *   RAZORPAY_KEY_ID=xxx RAZORPAY_KEY_SECRET=xxx node server/index.js
 */
const express = require("express");
const Razorpay = require("razorpay");

const app = express();
app.use(express.json());

const rzp = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// ---- policy: cause -> bounded action (mirrors index.html CAUSES table) ----
const POLICY = {
  insufficient_funds: { maxAttempts: 3, action: "retry_delayed", delayHours: 48 },
  card_expired: { maxAttempts: 1, action: "send_payment_link" },
  bank_decline: { maxAttempts: 3, action: "retry_immediate" },
  network_timeout: { maxAttempts: 3, action: "retry_immediate" },
  auth_3ds_failed: { maxAttempts: 2, action: "send_payment_link" },
  mandate_lapsed: { maxAttempts: 1, action: "reregister_mandate" },
};

// simple in-memory audit ledger (swap for a real DB in production)
const ledger = [];

function diagnose(errorCode) {
  // deterministic mapping first; ambiguous codes would fall through to an
  // LLM classifier call here (omitted — keep this reference file dependency-free)
  const map = {
    BAL_051: "insufficient_funds",
    CARD_EXP: "card_expired",
    BANK_5XX: "bank_decline",
    NET_TIMEOUT: "network_timeout",
    TDS_FAIL: "auth_3ds_failed",
    MANDATE_LAPSED: "mandate_lapsed",
  };
  return map[errorCode] || "unknown";
}

// Webhook: Razorpay calls this on payment.failed / subscription.charged.failed
app.post("/webhooks/razorpay", async (req, res) => {
  const event = req.body;
  const errorCode = event?.payload?.payment?.entity?.error_code;
  const paymentId = event?.payload?.payment?.entity?.id;
  const amount = event?.payload?.payment?.entity?.amount;

  const cause = diagnose(errorCode);
  const policy = POLICY[cause];

  if (!policy) {
    ledger.push({ paymentId, amount, cause, action: "escalate_unrecognised", outcome: "escalated" });
    return res.sendStatus(200);
  }

  // stopping rule: check prior attempts for this payment before acting again
  const priorAttempts = ledger.filter((l) => l.paymentId === paymentId).length;
  if (priorAttempts >= policy.maxAttempts) {
    ledger.push({ paymentId, amount, cause, action: "escalate_max_attempts", outcome: "escalated" });
    return res.sendStatus(200);
  }

  let outcome = "pending";
  try {
    if (policy.action === "send_payment_link") {
      const link = await rzp.paymentLink.create({
        amount,
        currency: "INR",
        description: `Retry for payment ${paymentId}`,
        notify: { sms: true, email: true },
      });
      outcome = `link_sent:${link.id}`;
    } else if (policy.action === "retry_immediate" || policy.action === "retry_delayed") {
      // In production: queue a delayed job for retry_delayed (delayHours),
      // or call the retry API immediately for retry_immediate.
      outcome = "retry_scheduled";
    } else if (policy.action === "reregister_mandate") {
      outcome = "mandate_reregistration_started";
    }
  } catch (err) {
    outcome = `error:${err.message}`;
  }

  ledger.push({ paymentId, amount, cause, action: policy.action, outcome, at: new Date().toISOString() });
  res.sendStatus(200);
});

app.get("/audit-trail", (_req, res) => res.json(ledger));

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Recover reference server on :${PORT}`));
