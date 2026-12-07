# Sales drafting agent (مساعد المبيعات): design

Status: MVP prototype on branch `claude/sales-ai-agent-14ca1a`. Not deployed, migration not applied.

**Built:** `sales-signals.ts`, `sales-playbook.ts` (with the confirmed price list), `sales-copilot.ts`, `sales-copilot-service.ts` (all with tests); the dashboard and mobile `draft` + feedback routes and a mobile `status` route; the `sales_drafts` migration and types; the **mobile UI** (a "اقترح رد" button in the conversation composer and a paste screen). **Not built:** the web dashboard UI (reps use the mobile app, decision 5), CRM reads (decision 6, skipped for now).

**To switch it on:** apply the migration, set `SALES_COPILOT_RESTAURANT_IDS` to the Nehgz Hub restaurant id on Vercel (optionally `SALES_COPILOT_MODEL` / `SALES_COPILOT_PRICE_BOOK`), deploy, and ship the mobile change (pure JS, no new native modules, so it is OTA-safe). Every other tenant sees nothing: the button and the paste entry only render when `/api/mobile/sales-copilot/status` says `enabled`.
Read first: [analysis-2026-12.md](analysis-2026-12.md).

## 1. What it does

A copilot for the Nehgz Hub sales reps (Salma, Manal, Layla). For one lead it **drafts** the next message:

- the **first message** to a new lead (opener),
- a **reply** to what the lead just said,
- a **follow-up** when the lead has gone quiet,

and returns 2–3 variants, each with a one-line reason ("this mirrors how CC-E closed: answer the price, then offer the 3-day trial"), the real examples it drew on, and any warnings ("the last two inbound messages look like the salon's auto-greeting; nobody human has replied yet").

**It never sends.** A human picks a variant, edits it and sends it from the inbox composer or the WhatsApp Business app. Nothing is queued to Twilio, and no campaign is triggered.

### Where it shows up (mobile app, decision 5)
1. **Conversation screen** (`mobile/app/(app)/inbox/[id].tsx`): a "✨ اقترح رد" chip above the composer when the rep has claimed the conversation. It opens a sheet with 2–3 variants (type: auto / opener / reply / follow-up, plus an optional steer such as "اعرض التجربة المجانية"). "استخدم" fills the composer; the rep edits and presses send. On send the app logs whether the draft was sent as is (`used`) or changed (`edited`).
2. **Paste mode** (`mobile/app/(app)/inbox/sales-copilot.tsx`, the ✨ button in the inbox header): the rep pastes a chat copied or exported (without media) from the WhatsApp Business app, or leaves it empty for a first message, and gets drafts with "نسخ / مشاركة". This is needed because the real sales chats live in the WhatsApp Business app, not in our DB, and there is no import (decision 1).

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

Each exemplar is tagged with the situations it fits and with its outcome (`won` / `engaged` / `ignored`). Retrieval takes the top-k `won` and `engaged` exemplars for the situation and keeps one `ignored` one as an explicit "don't write like this". Version 1 uses tags. Version 2 can switch to embeddings (`rag.ts` already embeds with `gemini-embedding-001`) once enough logged drafts exist.

### Where the exemplars come from
- **v1 (this MVP):** a hand-curated, **redacted** set in `src/lib/sales-playbook.ts`, built from the 15 chats read for the analysis. No names, numbers or business names.
- **v2 (no import, decision 1):** learn from what the reps actually send. `sales_drafts` logs every draft with the situation, the chosen variant and the final sent text. Drafts that were `used` or lightly `edited` in chats that later get the عميل حالي label become new exemplars after a manual review; `rejected` ones show which rules or exemplars to fix. Paste mode is the source of these logs for chats in the WhatsApp Business app.

## 3. Components (MVP)

| File | Role |
|---|---|
| `src/lib/sales-signals.ts` | Pure functions. Auto-reply detection, per-chat metrics (who started, dialogue, reply lag), situation classifier, parser for WhatsApp chat text exports and copy-paste |
| `src/lib/sales-playbook.ts` | Pure data. Rules, redacted exemplars, forbidden patterns, optional price list |
| `src/lib/sales-copilot.ts` | Exemplar selection, prompt builder, response parser, **guardrail lint**, `generateSalesDrafts()` with an injectable model call |
| `src/lib/sales-copilot-service.ts` | Shared server glue: membership check (owner or active team member), feature flag, tenant-scoped history load, transcript parsing, draft logging, feedback validation |
| `src/app/api/mobile/sales-copilot/draft/route.ts` (and the `dashboard` twin) | `POST {conversationId}` or `{transcript, restaurantId, repNames, lead?}` → drafts; best-effort log to `sales_drafts` |
| `src/app/api/mobile/sales-copilot/drafts/[id]/route.ts` (and the `dashboard` twin) | `PATCH {status, chosenVariant?, finalText?, note?}`: feedback (used / edited / rejected) |
| `src/app/api/mobile/sales-copilot/status/route.ts` | `GET ?restaurantId=` → `{enabled}`, so the UI stays hidden for other tenants |
| `supabase/migrations/20261206000000_sales_drafts.sql` | Additive `sales_drafts` table (tenant-scoped, RLS, indexes) |
| `mobile/components/sales-copilot-sheet.tsx` | Variant picker sheet (conversation and paste modes) |
| `mobile/app/(app)/inbox/sales-copilot.tsx` | Paste screen |
| `mobile/lib/sales-copilot.ts` | Pure helpers: situation labels, used/edited feedback, rep-name parsing |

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
1. **Replay set:** about 60 real decision points from chats the reps paste in (no import, decision 1) (a point where the rep replied after a human message), stratified by situation. For each one, generate drafts from the history up to that point.
2. **Blind rating by Salma or Manal**, 1–5: "would you send this as is / with small edits / not at all", with the real rep reply mixed in as a control. Target: the median draft is no worse than the real reply, and at least 70% are "send with small edits" or better.
3. **Guardrail suite** (unit tests plus the replay set): 100% of drafts pass `lintDraft` blocks, and 0 invented prices.
4. **Situation classifier accuracy** against hand labels on the replay set (target ≥ 85%).

**Online (after launch)**
- Logged in `sales_drafts`: **use rate** (draft used as is or edited), **edit distance** between the draft and the sent text, rejection reasons.
- **Outcome:** dialogue rate of copilot openers vs. the current PDF opener on the ~15 new leads a day, with an alternating split by day. With a 2% → 8% expected lift, about 150 leads per arm gives a usable signal. That is roughly 3 weeks.
- Downstream: share of leads reaching عميل حالي, and time to close.

## 5. What is deliberately not in the MVP
- Pulling chats out of WhatsApp Business automatically (declined, decision 1).
- Reading or writing the CRM (decision 6, skipped for now).
- Auto-sending, scheduled follow-ups, campaign creation.
- A web dashboard UI (the API exists; reps use the mobile app).

## 6. Decisions (answered by the owner, 2026-12-07)

| # | Question | Answer | What it changes |
|---|---|---|---|
| 1 | Import the sales number's history with wa-export? | **No.** | v2 exemplar mining from an import is off. Drafts work from (a) conversations already in our DB and (b) chats the rep pastes in. New exemplars are added by hand to `sales-playbook.ts`. |
| 2 | The price list | **باقة نمو الأعمال: 999 SAR instead of 1149 SAR.** | `DEFAULT_PRICE_BOOK` in `sales-playbook.ts`. A draft may contain 999 (the price) and 1149 (only as the struck-through "بدل" price); any other amount becomes `[السعر]`. The rule now also says "no negotiating or discounts of your own". `SALES_COPILOT_PRICE_BOOK` still overrides it (`[]` turns prices off). |
| 3 | Marketing promise | **A consultation marketing plan only.** | Rule wording: "خطة تسويقية استشارية فقط (نعطيه خطة ونصائح، والتنفيذ عليه)". The lint still warns on "نسوّق لك / ندير إعلاناتك / نضمن لك". |
| 4 | Label meaning | **عميل حالي = paying clients; مهتم = leads.** | عميل حالي is the `won` outcome; مهتم is `engaged`, not won. Matches the analysis. |
| 5 | Where the reps type | **The mobile app.** | The UI is built in the Expo app (suggest-reply sheet in the conversation screen plus a paste screen), not the web dashboard. The web route stays for later. |
| 6 | CRM read access | **Yes, but skipped for now** (2026-12-07). | The CRM is a separate Supabase project that our connector cannot see. When picked up again it needs a read-only key or the project added to the org; it would join deal stage and loss reason to leads by phone number. Not used by the MVP. |
| 7 | Stop sending passwords/OTPs over WhatsApp | **Yes.** | `lintDraft` blocks any draft that asks for or contains credentials or a code; onboarding should send a set-password link instead. |
