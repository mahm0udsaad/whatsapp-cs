-- Sales copilot drafts (مساعد المبيعات).
--
-- Every set of AI-drafted sales messages a rep asks for is logged here, together
-- with what the rep did with it (used as-is / edited / rejected). The table is
-- the evaluation + learning loop for the copilot: use rate, edit distance and
-- which exemplars produced drafts that were actually sent.
--
-- Nothing in this table is ever sent to WhatsApp. Drafts are suggestions only;
-- the rep sends from the inbox composer or the WhatsApp Business app.
--
-- Additive only. Server-managed: the dashboard API verifies tenant membership
-- and uses the service-role client, same pattern as
-- customer_satisfaction_analyses.

create table if not exists public.sales_drafts (
  id                  uuid primary key default gen_random_uuid(),
  restaurant_id       uuid not null references public.restaurants(id) on delete cascade,
  -- Null when the rep pasted a transcript from the WhatsApp Business app.
  conversation_id     uuid references public.conversations(id) on delete set null,
  source              text not null check (source in ('conversation', 'transcript')),
  kind                text not null check (kind in ('opener', 'reply', 'follow_up')),
  situation           text not null,
  variants            jsonb not null default '[]'::jsonb,
  warnings            jsonb not null default '[]'::jsonb,
  exemplar_ids        text[] not null default '{}',
  model               text not null,
  prompt_version      text not null,
  status              text not null default 'pending'
                        check (status in ('pending', 'used', 'edited', 'rejected')),
  chosen_variant      integer,
  final_text          text,
  feedback_note       text,
  created_by_user_id  uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists sales_drafts_restaurant_created_idx
  on public.sales_drafts (restaurant_id, created_at desc);

create index if not exists sales_drafts_conversation_created_idx
  on public.sales_drafts (conversation_id, created_at desc)
  where conversation_id is not null;

create index if not exists sales_drafts_restaurant_status_idx
  on public.sales_drafts (restaurant_id, status);

alter table public.sales_drafts enable row level security;

comment on table public.sales_drafts is
  'AI-drafted sales messages (suggestions only, never sent automatically) and the rep''s feedback on them.';
