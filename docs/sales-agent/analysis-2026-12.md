# How Nehgz Hub sales chats start: analysis (Dec 2026)

Scope: the sales conversations of Nehgz Hub (نحجز هب) with salons, spas and studios, and what separates the chats that became paying customers (label **عميل حالي**) from the rest. It is the input for the sales drafting agent in [design.md](design.md).

Everything here was read **read-only**. Customer names, phone numbers, business names and credentials are left out. Chats are referred to by codes (CC-A…CC-E for عميل حالي, S0…S9 for comparison chats).

## 1. Where the data actually is

| Source | What it holds | Used for |
|---|---|---|
| WhatsApp Business app of the sales number (used by the reps منال, سلمى and ليلى), opened in WhatsApp Web | **The real sales history.** 1,120 one-to-one chats, 18 Jul → 6 Dec 2026, with WhatsApp Business labels | Main dataset |
| Our Supabase, tenant Nehgz Hub (`11111111-…1001`, Twilio number) | 254 conversations (all `handler_mode = human`), 15 campaigns / 505 recipients, 13 carousel taps | Comparison only |
| CRM panel (sales-ar) | Deal stage, source and classification per lead. No API; only the rendered UI was read | Funnel context |

**What "عميل حالي" is (verified):** a **WhatsApp Business chat label** in the sales number's app. The labels there are مهتم, عميل محتمل, **عميل حالي**, عميل تجديد, قيد التجربه, plus one label per rep (منال 617 chats, سلمي 150, ليلى 103). It is not the CRM source "جديد لعميل حالي", and our own inbox has no such label: the only Nehgz Hub inbox label is "ما دفع", used 0 times.

Label counts: عميل حالي 6 chats, مهتم 19, قيد التجربه 2, عميل محتمل 1. Labels are applied by hand and only sparsely: 1,095 of 1,120 chats have no status label. So "no label" does not mean "lost".

### How it was read
- **All 1,120 chats, from metadata only.** WhatsApp Web's local store keeps the direction, timestamp, type (text, document, voice…) and labels of every message, but not the text, which is encrypted at rest. All counts and timings below come from this.
- **Full text for 15 chats**, read in the WhatsApp Web UI: 5 of the 6 عميل حالي chats and 10 comparison chats. The sixth عميل حالي chat was unread, so it was **not opened**; opening it would have sent a read receipt and cleared Salma's unread badge.
- **Opener variants** came from the chat-list previews of about 180 chats (no chat was opened for this).
- For one long عميل حالي chat (CC-D), WhatsApp Web only had history from day 33 on. Its opener is known from metadata only.

### Definitions
- **Any inbound:** the salon sent anything back.
- **Auto-reply:** the salon's own WhatsApp Business greeting or away message ("شكرا لك على تواصلك مع …", working hours, booking forms). Most salons have one.
- **Dialogue:** at least two human turns, meaning a customer message that arrives ≥90 s after our latest message, twice. This is the closest metadata proxy for "a real conversation started". It still counts a few delayed auto-replies (seen in S3, S7 and S8), so treat it as an upper bound.

## 2. Headline numbers (WhatsApp Business, all chats)

| | chats | any inbound | **dialogue** |
|---|---:|---:|---:|
| All chats we started | 1,104 | 56% | **6%** (≈66) |
| First message is **text** | 679 | 60% | **8%** |
| First message is a **PDF/document** | 378 | 50% | **2%** |
| First message is a video | 33 | 36% | 0% |
| First message is an image | 12 | 67% | 0% |
| Label **عميل حالي** (we started) | 5 | 100% | **100%** |
| Label مهتم (we started) | 15 | 73% | 53% |

- **We start almost every chat:** 1,104 of 1,120 (98.6%). Only 16 chats were started by the customer.
- **"They replied" is misleading.** 56% of chats get an inbound message, but most of those are the salon's auto-greeting, which arrives within seconds. Only about 6% become a dialogue.
- **PDF-first openers barely work:** 2% dialogue, against 8% for a plain-text opener, even though both get similar "any inbound" rates (auto-replies).
- **The trend is down,** following the switch to a mass PDF opener. Dialogue rate by month of first contact: Sep 13% (n=112), Oct 9% (426), **Nov 2% (526)**, Dec 0% (31, still early).
- Volume is steady at about 15 new chats a day, from both reps (dialogue rate: منال 8%, سلمي 9%, ليلى 4%).
- Of the human replies, about 37% came more than 12 hours after the first message. Patient follow-up matters.

Twilio side (our DB, for comparison): 159 conversations start with a customer message, because the campaign send itself is not stored as a message. **97 of those 159 first messages (61%) are salon auto-greetings.** Of the 94 chats that start with our template, 22 have two or more turns on each side.

## 3. The openers in use

From the chat-list previews (most recent chats), in order of frequency:

1. **Mass PDF opener** (most common in Nov–Dec): "مرحبا معك منال/سلمي من منصة نحجز . باختصار نحجز هب يخدم صالونك في جزئين: يجيب لك عميلات ويرجّعهم (حجز أونلاين، هدايا، بطاقة ولاء)، ويرتب لك التشغيل (كاشير، محاسبة، موارد بشرية)… أرفقت لك ملف…", with a 10-page PDF. **2% dialogue.**
2. **Campaign opener** "يا هلا فيك معك سلمي من منصة نحجز HUB …".
3. **Vertical-specific opener**, for example "نقدم لأستديوهات التصوير نظام حجوزات…" or "يساعدك تطورين خدماتك المنزلية…", often followed by "هذا شغلنا لعميل" and a portfolio link.
4. **Follow-up after a phone call:** "مرحبا انا منال الي كلمتك تو بخصوص …" or "تواصلت معك اليوم / قبل شوي". **This is how most closed deals started** (see §4).
5. A video or "نموذج من شغلنا" link on its own: 0% dialogue.

## 4. The عميل حالي chats: how they started and how they ended

| Chat | How it started | First human reply | What the rep did next | Outcome |
|---|---|---|---|---|
| CC-A home-service salon | Cold PDF opener (#1) | "كم الرسوم ؟", same evening | Gave the price straight away (annual 1149, "شامل كل المزايا الي بالملف"), offered a call now, then a Google Meet with "التقني" on day 5, a 24-hour month-end discount (999) and an invoice | **Paid on day 5** |
| CC-B women's salon, loyalty only | Warm referral: "مرحبا [name]… قالت لي اني اتواصل معك بخصوص الاجتماع" | 76 min: "متى يناسبك انتي؟" | Proposed a concrete slot ("بكرا الجمعه الساعه 5 العصر شرايك؟"), short Meet, quoted the National Day offer price on the call; customer countered and the rep accepted | **Paid on day 2** (discounted) |
| CC-C salon staff number | Customer already on a 3-day free trial: "مرحبا انا منال من منصة نحجز / امريني" | Within 1 min, a how-to question | Fast practical answers (QR vs link, short video, voice notes), day-2 check-in, honest last-day nudge | **Subscribed on day 5** |
| CC-D salon + tailoring | 4 messages from us before the first reply (text not on web) | 27 min | Lots of voice notes, gift-card bundles built together with the customer, paid in 3 instalments of 330 | **Paid**; onboarding ran for weeks |
| CC-E owner of CC-C's salon | **Right after a phone call:** "الي كلمتك تو بخصوص نقاط الولاء" + one-line value + "سعرها 700 دفعها سنوي ما ناخذ اي عموله" + "خصم خاص لو اشتركتي اليوم" | "تمام", within minutes | Day 2: "ممكن اسوي لك تجربه مجانيه لمدة ثلاث ايام… شرايك؟" → set up the same day → last-day nudge "ما ودي تروح عليك" → price 599 → "اخاف يروح العرض عليك" | **Paid on day 5** |
| (6th, unread) | The customer started, with a voice note | – | Rep replied 23 h later | Not opened |

**What the winning chats have in common**
1. **A warm start.** 3 of the 5 readable chats opened after a phone call, a referral or a trial; only one (CC-A) answered the cold PDF blast. Every one of them reached a human reply within 76 minutes.
2. **The first human reply is a buying question:** the price ("كم الرسوم؟", "بكم السنه"), a time ("متى يناسبك؟") or a how-to.
3. **The rep answers that exact question in one or two short messages** (price, slot, how-to) and then proposes **one concrete next step** (a call now, a Meet at a named time, or a 3-day free trial).
4. **The trial is the bridge:** set up the same day (QR + short video), a check-in the same or next day, an honest nudge on the last day, then the invoice.
5. **A time-limited price closes** (24 h month-end, National Day, "اخاف يروح العرض عليك"), followed by a payment link, an invoice or a bank transfer.
6. **Time to close is 2–5 days.**
7. **After the sale:** onboarding data is collected at once (logo, English name, email, services and prices, staff, working hours, delivery areas), then a dashboard link, loyalty card and gift cards, and a check-in after about 1–2 weeks.

## 5. Comparison chats: what gets ignored or stalls

- **S3, S7, S8, S9 (PDF opener):** only auto-greetings or salon promos come back. S3 still got the label **مهتم**, so labels are applied optimistically.
- **S5:** the opener reached reception, and the rep asked "ارسلي لي رقم الاداره عشان ارسل لها الملف". Reception gave the manager's number in under a minute. **Asking for the decision-maker works.**
- **S4 (vertical opener):** the manager replied 4 h later with "ممكن نتواصل على التليفون" and the rep called immediately. **The phone call is the bridge to a sale.**
- **S6 (follow-up after a call):** a polite brush-off ("انشالله بس يصير عنه حجز نكلمك").
- **S0 (photo studio, مهتم):** "ودي في الخدمه" but then stalls ("انشغلت", "برد عليك بكرا"). The rep follows up every 1–3 days and starts designing a logo nobody asked for.
- **S2 (salon not yet open):** the customer said "شهرين 3 شهور". The rep pushed hard ("749 طوال سنين اشتراككم… لو ماجيت بعد شهرين… 1149", "الي انا سويته مجازفه") and the customer cooled ("ماندري حين او ميتين"). **A timing objection needs a dated follow-up, not pressure.**

## 6. Risks found in the chats (to fix in the process, not only in the agent)

1. **Credentials and OTPs in chat:** the dashboard username and password are sent in plain WhatsApp text, and in CC-D the customer was asked to forward a payment-provider verification code. The agent must never ask for or repeat a password or OTP.
2. **Prices quoted are inconsistent:** 1149, 999, 990, 749, 700, 599, 596, 400 and 396 all appear, and in one chat **the customer set the price** ("كم السعر المناسب لك" → 396 accepted). The agent must not invent prices; it needs a single price list.
3. **Marketing expectations:** one paying customer (CC-A) "سجلت معاكم عشان التسويق". A month later she had not opened the platform, and the rep had to explain "ما نسوّق لك، نقدّم لك استشارات" before the team escalated it to management. Claims about marketing need one agreed wording.
4. **Dialect:** one rep writes in Egyptian dialect ("بصي", "حضرتك", "حنبعت") to Saudi customers. It worked in CC-D, but it does not match the rest of the brand voice.
5. **No-reply is invisible:** auto-greetings look like replies in WhatsApp, so a chat that never had a human answer can look active.

## 7. CRM snapshot (read from the UI, for context only)

Stage counts shown on the sales page: مكتملة 6, انتظار الدفع 1, تجهيز 1, تفاوض 12, تجريبي 3, كنسل التجربة 3, مرفوض مع سبب 292. Today 61 new "استهداف" leads were assigned to Salma in قيد التواصل. The CRM is not linked to the chats; joining the two would need phone-number matching (open question in the design doc).

## 8. What this means for the agent

- Optimise for **dialogue**, not "any reply". Detect auto-replies and say so to the rep.
- **Short, personal, text-only openers** that name a reason for writing (a call, a referral, a trial, the salon's specific situation) and ask **one** easy question. No PDF in the first message; the file comes after the customer replies.
- When the first human reply is a question, **answer it directly** and propose one concrete next step (call now / a Meet at a time / a 3-day trial).
- Built-in trial cadence: setup the same day, check-in the next day, last-day nudge.
- Timing objection → agree on a date and follow up then; no pressure.
- Gatekeeper → ask for the decision-maker's number.
- Hard guardrails: no prices outside the price list, no passwords or OTPs, no promises to "do the marketing", Saudi dialect.

The sample of won chats is small (5 readable). Treat these as hypotheses that the agent should be tested against, not as proven rules (see the evaluation plan in the design doc).
