# Sales drafting agent (مساعد المبيعات): design

Status: MVP prototype on branch `claude/sales-ai-agent-14ca1a`. Not deployed, migration not applied.

**Built so far:** `sales-signals.ts`, `sales-playbook.ts`, `sales-copilot.ts` (with tests), the `POST /draft` route, the `sales_drafts` migration and types. **Not built yet:** the `PATCH` feedback route, the inbox "✨ اقترح رد" button, and the paste page (`sales-draft-panel.tsx`). Those rows in §3 are the plan.
Read first: [analysis-2026-12.md](analysis-2026-12.md).

## 1. What it does

A copilot for the Nehgz Hub sales reps (Salma, Manal, Layla). For one lead it **drafts** the next message:

- the **first message** to a new lead (opener),
- a **reply** to what the lead just said,
- a **follow-up** when the lead has gone quiet,

and returns 2–3 variants, each with a one-line reason ("this mirrors how CC-E closed: answer the price, then offer the 3-day trial"), the real examples it drew on, and any warnings ("the last two inbound messages look like the salon's auto-greeting; nobody human has replied yet").

**It never sends.** A human picks a variant, edits it and sends it from the inbox composer or the WhatsApp Business app. Nothing is queued to Twilio, and no campaign is triggered.

### Where it shows up
1. **Dashboard inbox** (`/dashboard/inbox`): a "✨ اقترح رد" button next to the composer for conversations in human mode. Choosing a variant fills the composer; the rep still presses send.
2. **Paste mode** (`/dashboard/sales-copilot`): the rep pastes a chat copied or exported from the WhatsApp Business app and gets drafts. This is needed because the real sales chats live in the WhatsApp Business app today, not in our DB (see the analysis, §1).

## 2. How it "learns" from the real chats: retrieval and a playbook, not fine-tuning

**Choice: in-context learning.** The prompt is built from (a) a **playbook** of rules distilled from the analysis, (b) **few-shot exemplars**, meaning real, redacted message snippets picked for the current situation, and (c) the conversation so far. No fine-tuning.

Why:
- **The data is tiny.** 6 won chats and about 66 real dialogues out of 1,104. Fine-tuning on that would overfit to a handful of customers and to the reps' mistakes (passwords in chat, ad-hoc prices).
- **The facts change weekly** (prices, offers, products such as HR and themes). They belong in editable data, not in model weights.
- **It has to be explainable to the rep and the owner.** Every draft points to the examples it used, so a bad draft can be traced to a bad example or rule and fixed the same day.
- **It fits the stack:** Gemini through the Vercel AI SDK, as already used by `rag.ts` and `ai-manager-*`, with no new infrastructure.

### Situation → exemplars
A deterministic classifier (`classifySalesSituation`) reads the conversation and returns one of:

`new_lead` · `opener_no_reply` · `auto_reply_only` · `price_question` · `meeting_scheduling` · `call_requested` · `timing_objection` · `gatekeeper` · `trial_active` · `trial_last_day` · `post_sale` · `general_reply`

Each exemplar is tagged with the situations it fits and with its outcome (`won` / `engaged` / `ignored`). Retrieval takes the top-k `won` and `engaged` exemplars for the situation and keeps one `ignored` one as an explicit "don't write like this". Version 1 uses tags. Version 2 can switch to embeddings over the full imported history (`rag.ts` already embeds with `gemini-embedding-001`) once that history is in the DB.

### Where the exemplars come from
- **v1 (this MVP):** a hand-curated, **redacted** set in `src/lib/sales-playbook.ts`, built from the 15 chats read for the analysis. No names, numbers or business names.
- **v2:** the sales number's WhatsApp history imported into the DB through the existing **wa-export** service (puppeteer WhatsApp Web) and `export-ingest.ts`, with WhatsApp Business **labels** added to the export. Exemplars are then mined automatically: for each chat, outcome = label (عميل حالي → won, مهتم → engaged, else dialogue/no-dialogue from `sales-signals.ts` metrics). This is the "database collected from a web browser". Needs the user's OK and a QR scan (open question 1).

## 3. Components (MVP)

| File | Role |
|---|---|
| `src/lib/sales-signals.ts` | Pure functions. Auto-reply detection, per-chat metrics (who started, dialogue, reply lag), situation classifier, parser for WhatsApp chat text exports and copy-paste |
| `src/lib/sales-playbook.ts` | Pure data. Rules, redacted exemplars, forbidden patterns, optional price list |
| `src/lib/sales-copilot.ts` | Exemplar selection, prompt builder, response parser, **guardrail lint**, `generateSalesDrafts()` with an injectable model call |
| `src/app/api/dashboard/sales-copilot/draft/route.ts` | `POST {conversationId}` or `{transcript, repNames}`. Checks auth, membership and the feature flag, loads tenant-scoped history, generates, best-effort logs to `sales_drafts` |
| `src/app/api/dashboard/sales-copilot/drafts/[id]/route.ts` | `PATCH {status, finalText}`: feedback (used / edited / rejected) |
| `supabase/migrations/20261206000000_sales_drafts.sql` | Additive `sales_drafts` table (tenant-scoped, RLS, indexes) |
| `src/components/dashboard/sales-draft-panel.tsx` | Variant picker used by the inbox and the paste page |

### Rules this follows
- **No LLM work in the webhook.** Drafting runs only when a rep clicks, in a dashboard request. Nothing is added to `ai-reply-jobs`; the queue stays the bot's path. (If drafts should later be pre-computed when a lead replies, that becomes a job type processed by the worker, never inline.)
- **Tenant isolation:** the conversation is loaded by id, and the caller must be the owner or an active team member of *that conversation's* `restaurant_id`. History is read only for that conversation. Exemplars are Nehgz Hub's own, and the feature is gated per tenant (`SALES_COPILOT_RESTAURANT_IDS`), so no other tenant sees it.
- **No sending:** the API returns text only, and the UI fills the composer.
- **PII:** no customer name or number goes into exemplars. The live prompt contains the current lead's own conversation only, and the lead's phone number is never put into the prompt.

### Guardrails (enforced in code by `lintDraft`, not only in the prompt)
- Never ask for, or send, a password, username, OTP or "verification code" (blocks the draft).
- No price in a draft unless it is in the configured price list; otherwise the draft carries the placeholder `[السعر]` and a warning.
- No "we do your marketing / نسوّق لك" claims (warning).
- No attachments or links in an opener (warning), length limits (an opener of about 350 characters max), and a cap on Egyptian-dialect markers (warning).

## 4. Evaluation

**Offline (before any rep uses it)**
1. **Replay set:** about 60 real decision points from the imported history (a point where the rep replied after a human message), stratified by situation. For each one, generate drafts from the history up to that point.
2. **Blind rating by Salma or Manal**, 1–5: "would you send this as is / with small edits / not at all", with the real rep reply mixed in as a control. Target: the median draft is no worse than the real reply, and at least 70% are "send with small edits" or better.
3. **Guardrail suite** (unit tests plus the replay set): 100% of drafts pass `lintDraft` blocks, and 0 invented prices.
4. **Situation classifier accuracy** against hand labels on the replay set (target ≥ 85%).

**Online (after launch)**
- Logged in `sales_drafts`: **use rate** (draft used as is or edited), **edit distance** between the draft and the sent text, rejection reasons.
- **Outcome:** dialogue rate of copilot openers vs. the current PDF opener on the ~15 new leads a day, with an alternating split by day. With a 2% → 8% expected lift, about 150 leads per arm gives a usable signal. That is roughly 3 weeks.
- Downstream: share of leads reaching عميل حالي, and time to close.

## 5. What is deliberately not in the MVP
- Pulling chats out of WhatsApp Business automatically (needs wa-export plus a QR scan by the user).
- Writing to the CRM, or reading it through an API (none exists).
- Auto-sending, scheduled follow-ups, campaign creation.
- The mobile app UI (the API is shared, so adding a mobile button later is small).

## 6. Open questions for the user

1. **Import the sales number's history?** May we run wa-export on the sales WhatsApp Business number (Salma scans a QR) and ingest it under the Nehgz Hub tenant, including labels? That unlocks automatic exemplar mining and the offline evaluation.
2. **The price list:** which prices and offers are valid today (1149 annual? 999 month-end? 700/599 loyalty-only? instalments?), and is the rep allowed to negotiate? Until this is answered, drafts use `[السعر]`.
3. **Marketing promise:** what exactly is included ("استشارات تسويقية"? partner agencies?), so the agent uses one agreed sentence.
4. **Labels:** does عميل حالي always mean "paid"? Who applies مهتم? Can the reps label consistently (it is the outcome signal the agent learns from)?
5. **Where the reps type:** in the WhatsApp Business app on the phone, the web dashboard, or the mobile app? This decides whether paste mode is enough or the import (question 1) is needed first.
6. **The CRM:** can we get read access to the deals data (stage, outcome, loss reason) to join on phone number? Today it is UI-only.
7. **Security:** agree to stop sending dashboard passwords and OTPs over WhatsApp (send a set-password link instead).
