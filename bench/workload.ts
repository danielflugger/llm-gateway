/**
 * Synthetic but labeled traffic for an online store + subscription support assistant
 * and an internal engineering helper. Every request carries ground truth:
 *   key       - what the correct answer depends on (intent + parameters)
 *   expect    - the tier a careful engineer would pick
 *   outTokens - typical completion length for that kind of request
 * The mix, repeat rates and lengths are assumptions, stated in bench/README.md.
 */
import type { ChatRequest, Tier } from "../src/core/types";

export interface Item { req: ChatRequest; key: string; family: string; expect: Tier; outTokens: number }

// Each intent: paraphrases. "{n}" is replaced with an order/invoice number.
const FAQ: Record<string, string[]> = {
  "cancel-subscription": ["How do I cancel my subscription?", "How can I stop my subscription from renewing?", "I want to end my subscription, how?", "Cancel subscription steps please"],
  "cancel-order": ["How do I cancel my order?", "Can I cancel an order I just placed?", "I need to cancel the order I made today", "What's the way to cancel an order?"],
  "pause-subscription": ["Can I pause my subscription for a month?", "Is there a way to pause the subscription temporarily?", "How do I put my subscription on hold?", "Pause subscription option?"],
  "reset-password": ["How do I reset my password?", "I forgot my password, what do I do?", "Password reset link isn't something I can find, help", "How can I change a forgotten password?"],
  "change-email": ["How do I change the email on my account?", "Can I update my account email address?", "I need to use a different email for my account", "Where do I edit my login email?"],
  "refund-policy": ["What is your refund policy?", "Do you give refunds?", "How do refunds work at your store?", "Can I get my money back if I don't like it?"],
  "refund-status": ["When will I get my refund for order {n}?", "What's the status of the refund on order {n}?", "Refund for order {n} hasn't arrived yet", "Has the refund for order {n} been processed?"],
  "order-status": ["Where is my order {n}?", "Has order {n} shipped yet?", "Tracking for order {n} please", "What's the delivery status of order {n}?"],
  "shipping-times": ["How long does shipping take?", "What are your delivery times?", "How many days until my package arrives usually?", "Standard shipping time?"],
  "intl-shipping": ["Do you ship internationally?", "Can you deliver to Canada or Europe?", "Is shipping outside the US available?", "Do you ship to other countries?"],
  "return-item": ["How do I return an item?", "What's the process to send something back?", "I want to return a product, what do I do?", "Return instructions please"],
  "exchange-size": ["Can I exchange for a different size?", "How do I swap an item for another size?", "The size is wrong, can I exchange it?", "Size exchange process?"],
  "update-card": ["How do I update my payment card?", "I need to change the credit card on file", "Where can I replace my card details?", "Update billing card how?"],
  "invoice-download": ["Where can I download my invoice?", "How do I get a copy of my invoice?", "I need an invoice PDF for my purchase", "Download invoice for accounting?"],
  "invoice-copy-n": ["Can you resend invoice {n}?", "Please send me a copy of invoice {n}", "I need invoice {n} again", "Resend invoice number {n}"],
  "plan-upgrade": ["How do I upgrade my plan?", "Can I move to a higher plan?", "What's the way to upgrade to Pro?", "Upgrade plan steps?"],
  "plan-downgrade": ["How do I downgrade my plan?", "Can I switch to a cheaper plan?", "I want a lower tier plan", "Downgrade plan steps?"],
  "add-seat": ["How do I add a seat to my workspace?", "Can I add another user to our workspace?", "Adding a team member to the workspace, how?", "Invite a new seat to workspace?"],
  "remove-seat": ["How do I remove a seat from my workspace?", "Can I take a user off our workspace?", "Removing a team member from the workspace, how?", "Delete a seat in workspace?"],
  "delete-account": ["How do I delete my account?", "I want my account permanently removed", "Close my account for good, how?", "Account deletion process?"],
  "support-hours": ["What are your support hours?", "When is customer support available?", "What time can I reach support?", "Are you open on weekends for support?"],
  "gift-card": ["Do you sell gift cards?", "Can I buy a gift card?", "Are gift cards available?", "Gift card purchase options?"],
  "promo-code": ["Why isn't my promo code working?", "My discount code is not applying", "Promo code says invalid, why?", "Coupon not accepted at checkout"],
  "export-data": ["How do I export my project data?", "Can I download all my project data?", "Export project to CSV?", "Is there a way to back up my project data?"],
};

const TICKETS = ["app crashes when I open settings", "charged twice this month", "can't log in after update", "feature request: dark mode",
  "invoice shows wrong company name", "package arrived damaged", "slow page loads on dashboard", "integration with calendar stopped syncing",
  "want to change billing address", "promo code expired early", "mobile app won't upload photos", "export to CSV is missing columns"];
const PRODUCTS = ["linen shirt", "trail runner shoes", "ceramic mug set", "wool throw blanket", "standing desk", "noise cancelling headphones"];

const HEAVY = [
  "Write a Python function that merges overlapping intervals and include unit tests.",
  "Write a SQL query that finds customers whose spend dropped more than 30% month over month, with explanation.",
  "Design a retry and idempotency strategy for our payment webhook handler and explain the trade-offs.",
  "Debug this: TypeError: Cannot read properties of undefined (reading 'map') at OrdersTable.render (OrdersTable.tsx:42)",
  "Refactor this function to remove the N+1 query:\n```python\nfor o in orders:\n    o.items = db.query(Item).filter(Item.order_id == o.id).all()\n```",
  "Analyze our churn drivers from these notes and propose three experiments: users cite price, missing integrations, and slow support.",
  "Write a TypeScript function that debounces API calls and cancels stale requests.",
  "Compare Postgres row-level security vs application-level tenancy checks for a multi-tenant SaaS and recommend one.",
  "Design a schema for subscription billing with proration, trials and seat changes.",
  "Write a migration plan to move our image uploads from GCS to R2 with zero downtime.",
  "Explain why our p95 latency doubles at 9am and how to find the root cause; we use Cloud Run and Postgres.",
  "Generate integration tests for the checkout API covering coupons, taxes and failed payments.",
  "Review this pull request description and list risks: we replace the session store with Redis and change cookie domain.",
  "Write a Python script that reconciles Stripe payouts with our orders table and reports mismatches.",
  "Plan for rolling out feature flags across web and mobile with a kill switch; include failure modes.",
  "Optimize this query:\nSELECT * FROM events WHERE user_id IN (SELECT id FROM users WHERE plan='pro') ORDER BY ts DESC",
  "Threat model our password reset flow and list mitigations.",
  "Implement a token bucket rate limiter class in Go with tests.",
  "Evaluate whether we should build or buy a search service for 2M products; consider cost, latency, relevance tuning.",
  "Derive the expected cache hit rate for a Zipf(1.0) workload over 500 keys with an LRU of 100.",
];

// Free-form questions that are unique (long tail) - should never be served from cache.
const COLORS = ["navy", "sage", "charcoal", "sand", "rust", "ivory"];
const LONG_TAIL = [
  (p: string, c: string) => `Does the ${p} come in ${c}?`,
  (p: string, c: string) => `Is the ${c} ${p} back in stock soon?`,
  (p: string, c: string) => `How do I wash the ${p} in ${c} without fading?`,
  (p: string, c: string) => `Can I order the ${p} in ${c} as a gift with a note?`,
];

// Requests a keyword router can get wrong: easy questions that look hard, hard ones that look easy.
const LOOKS_HARD_IS_EASY = [
  "Why was I charged twice this month?", "Compare the Basic and Pro plans for me", "Explain how gift cards work",
  "Why is my promo code being rejected?", "Can you review my order before it ships?",
];
const LOOKS_EASY_IS_HARD = [
  "Our webhook sometimes processes the same payment twice. What should we change?",
  "Customers in the EU see prices without VAT on the cart page but with VAT at checkout. What is going on and how do we fix it?",
  "Monthly revenue in the dashboard is 4% lower than in Stripe. List the likely causes in order of probability.",
  "We have 3 engineers and 6 weeks. Which of these should we ship first: search, saved carts, or a loyalty program?",
  "A customer says they were logged into someone else's account after resetting their password. What do we check first?",
];
const TEAMS = ["checkout", "payments", "search", "mobile", "growth", "warehouse", "support tooling"];

const SYSTEM_SUPPORT = "You are the support assistant for an online store that also sells subscriptions. " +
  "Answer in 2-4 sentences. Policies: free returns within 30 days; refunds post 5-7 business days after the return is scanned; " +
  "subscriptions can be paused for up to 3 months from Account > Subscription; support hours are 8am-8pm ET Monday to Saturday; " +
  "standard shipping is 3-5 business days, express 1-2; international shipping to 40 countries; gift cards from $25 to $500; " +
  "promo codes cannot be combined and exclude sale items. Never invent order details; if an order number is given, say you are looking it up.";

const SYSTEM_TOOLS = "You are an internal assistant for the operations team. Reply with only the requested output.";

export function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function zipfPicker(n: number, s: number, r: () => number) {
  const w = Array.from({ length: n }, (_, i) => 1 / Math.pow(i + 1, s));
  const tot = w.reduce((a, b) => a + b, 0);
  return () => { let x = r() * tot; for (let i = 0; i < n; i++) { x -= w[i]; if (x <= 0) return i; } return n - 1; };
}

export function workload(n = 2000, seed = 42): Item[] {
  const r = rng(seed);
  const intents = Object.keys(FAQ);
  const pickIntent = zipfPicker(intents.length, 0.9, r);
  const pickHeavy = zipfPicker(HEAVY.length, 0.8, r);
  const orderIds = Array.from({ length: 60 }, () => String(10000 + Math.floor(r() * 89999)));
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const items: Item[] = [];
  for (let i = 0; i < n; i++) {
    const x = r();
    if (x < 0.45) {
      const intent = intents[pickIntent()];
      const id = pick(orderIds);
      const text = pick(FAQ[intent]).replace("{n}", id);
      const key = FAQ[intent][0].includes("{n}") ? `${intent}:${id}` : intent;
      items.push({ req: { messages: [{ role: "system", content: SYSTEM_SUPPORT }, { role: "user", content: text }], temperature: 0, max_tokens: 400 },
        key, family: "faq", expect: "light", outTokens: 120 });
    } else if (x < 0.52) {
      const text = pick(LONG_TAIL)(pick(PRODUCTS), pick(COLORS));
      items.push({ req: { messages: [{ role: "system", content: SYSTEM_SUPPORT }, { role: "user", content: text }], temperature: 0, max_tokens: 400 },
        key: `tail:${text}`, family: "faq-long-tail", expect: "light", outTokens: 120 });
    } else if (x < 0.55) {
      const text = pick(LOOKS_HARD_IS_EASY);
      items.push({ req: { messages: [{ role: "system", content: SYSTEM_SUPPORT }, { role: "user", content: text }], temperature: 0, max_tokens: 400 },
        key: `tricky-easy:${text}`, family: "tricky-easy", expect: "light", outTokens: 150 });
    } else if (x < 0.58) {
      const text = `${pick(LOOKS_EASY_IS_HARD)} (team: ${pick(TEAMS)}, ticket ENG-${1000 + Math.floor(r() * 9000)})`;
      items.push({ req: { messages: [{ role: "system", content: "You are a senior engineer helping the team." }, { role: "user", content: text }], temperature: 0, max_tokens: 4000 },
        key: `tricky-hard:${text}`, family: "tricky-hard", expect: "heavy", outTokens: 700 });
    } else if (x < 0.70) {
      const t = `${pick(TICKETS)} (customer #${Math.floor(r() * 1e6)})`;
      items.push({ req: { messages: [{ role: "system", content: SYSTEM_TOOLS }, { role: "user", content: `Classify this support ticket as billing, bug, shipping, account or feature request. Reply with only the label.\n\nTicket: ${t}` }], temperature: 0, max_tokens: 10 },
        key: `classify:${t}`, family: "classify", expect: "light", outTokens: 4 });
    } else if (x < 0.80) {
      const p = pick(PRODUCTS);
      const review = `Bought the ${p} ${Math.floor(r() * 11) + 2} weeks ago. ${pick(["Quality is great", "Stitching came loose", "Color matches photos", "Arrived late"])}. ${pick(["Would buy again", "Returning it", "Fits as expected", "Customer service was quick"])}.`;
      items.push({ req: { messages: [{ role: "system", content: SYSTEM_TOOLS }, { role: "user", content: `Extract product, sentiment (positive/negative/mixed) and issues as JSON from this review:\n${review}` }], temperature: 0, max_tokens: 200 },
        key: `extract:${review}`, family: "extract", expect: "light", outTokens: 60 });
    } else {
      // Mostly unique engineering requests (different team/context); ~10% are exact
      // re-sends of an earlier request (client retries, double submits, reruns).
      const prev = items.filter(p => p.family === "heavy");
      if (prev.length && r() < 0.1) { items.push({ ...pick(prev) }); continue; }
      const q = `${HEAVY[pickHeavy()]}\nContext: ${pick(TEAMS)} team, service v${1 + Math.floor(r() * 9)}.${Math.floor(r() * 20)}, ${100 + Math.floor(r() * 9900)} requests/min.`;
      items.push({ req: { messages: [{ role: "system", content: "You are a senior engineer helping the team." }, { role: "user", content: q }], temperature: 0, max_tokens: 4000 },
        key: `heavy:${q}`, family: "heavy", expect: "heavy", outTokens: 700 });
    }
  }
  return items;
}

export const ACTIONS: Record<string, string[]> = {
  cancel: ["cancel", "stop", "end", "terminate"], pause: ["pause", "hold", "suspend"],
  upgrade: ["upgrade", "higher"], downgrade: ["downgrade", "cheaper", "lower"],
  add: ["add", "adding", "invite", "another"], drop: ["remove", "removing", "take", "delete"],
  reset: ["reset", "forgot", "forgotten"], change: ["change", "update", "edit", "replace", "different"],
  return: ["return", "send something back"], exchange: ["exchange", "swap"],
  download: ["download", "copy", "pdf"], resend: ["resend", "again", "send me"],
};

export const ENTITIES = ["order", "invoice", "subscription", "account", "password", "refund", "plan", "seat",
  "workspace", "project", "payment", "card", "return", "exchange", "gift", "promo", "shipping", "support", "email"];
