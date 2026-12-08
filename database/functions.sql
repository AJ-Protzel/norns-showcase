-- Every function in the public schema, exactly as the live database holds them.
--
-- Regenerated 2026-11-18 with pg_get_functiondef, not written by hand, so this is
-- the real source rather than a copy that drifted. Regenerate the same way:
--
--   select string_agg(pg_get_functiondef(p.oid), E';\n\n' order by p.proname)
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public';
--
-- This is the one part of the schema that could not be reconstructed from
-- SCHEMA.md if it were lost. Tables and constraints are described there in
-- prose; logic has to be kept as logic.
--
-- Every definition is CREATE OR REPLACE, so running this file against the live
-- database is safe and idempotent. Grants are not part of a definition: who may
-- execute each function is in SCHEMA.md, and a re-run leaves grants untouched.

CREATE OR REPLACE FUNCTION public.accountant_alias_pattern(raw text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select btrim(x.m[1])
    from regexp_matches(coalesce(raw, ''), '[A-Za-z''& ]+', 'g') with ordinality as x(m, n)
   where length(btrim(x.m[1])) >= 5
     and lower(btrim(x.m[1])) not in ('paypal', 'square', 'payp', 'ppal')
   order by x.n
   limit 1;
$function$
;

CREATE OR REPLACE FUNCTION public.accountant_clean_name(raw text)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(
    (select a.clean_name from norns_balance_merchant_aliases a
      where position(lower(a.raw_pattern) in lower(raw)) > 0
      order by length(a.raw_pattern) desc limit 1),
    initcap(regexp_replace(regexp_replace(raw, '[0-9#*]+', ' ', 'g'), '\s+', ' ', 'g'))
  );
$function$
;

CREATE OR REPLACE FUNCTION public.accountant_delivery_upsert(r jsonb, p_thread text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare d date := coalesce(nullif(r ->> 'on', '')::date, (now() at time zone 'America/Los_Angeles')::date);
        s text := r ->> 'status';
begin
  insert into norns_money_deliveries as a (merchant, items, status, carrier, tracking, order_ref, gmail_thread_id,
                                          shipped_on, delivered_on)
  values (left(btrim(r ->> 'merchant'), 40), nullif(left(btrim(coalesce(r ->> 'items', '')), 120), ''), s,
          nullif(btrim(coalesce(r ->> 'carrier', '')), ''), nullif(btrim(coalesce(r ->> 'tracking', '')), ''),
          nullif(btrim(coalesce(r ->> 'order_ref', '')), ''), p_thread,
          case when s <> 'returned' then d end, case when s = 'delivered' then d end)
  on conflict (lower(merchant), coalesce(order_ref, gmail_thread_id, '')) do update
    set status       = case when a.status in ('delivered', 'returned') and excluded.status not in ('delivered', 'returned')
                            then a.status else excluded.status end,
        items        = coalesce(a.items, excluded.items),
        carrier      = coalesce(excluded.carrier, a.carrier),
        tracking     = coalesce(excluded.tracking, a.tracking),
        shipped_on   = least(a.shipped_on, excluded.shipped_on),
        delivered_on = coalesce(a.delivered_on, excluded.delivered_on),
        updated_at   = now();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.accountant_feed_key_ok(p_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(p_key, '') <> ''
     and exists (select 1 from vault.decrypted_secrets
                  where name = 'bank_feed_key' and decrypted_secret = p_key);
$function$
;

CREATE OR REPLACE FUNCTION public.accountant_ingest(rows jsonb)
 RETURNS TABLE(inserted integer, skipped integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare ins int := 0; skp int := 0;
begin
  -- a pending charge is skipped; it arrives again once it posts
  with incoming as (
    select
      (r->>'account_id')::bigint                as account_id,
      (r->>'date')::date                        as date,
      (r->>'amount')::numeric(12,2)             as amount,
      accountant_clean_name(r->>'description')  as description,
      r->>'description'                         as raw_description,
      r->>'external_id'                         as external_id
    from jsonb_array_elements(rows) as r
    where not coalesce((r->>'pending')::boolean, false)
  ),
  done as (
    insert into norns_balance_transactions
      (account_id, date, amount, description, raw_description, category, external_id)
    -- money in is income, a refund included, unless the merchant map calls it a transfer
    select i.account_id, i.date, i.amount, i.description, i.raw_description,
           case when i.amount > 0 and c.category not in ('income', 'transfer') then 'income' else c.category end,
           i.external_id
    from incoming i
    left join norns_balance_merchant_categories c on c.clean_name = i.description
    on conflict (external_id) do nothing
    returning 1
  )
  select count(*)::int into ins from done;
  select (jsonb_array_length(rows) - ins)::int into skp;
  return query select ins, skp;
end $function$
;

CREATE OR REPLACE FUNCTION public.accountant_match_orders()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
-- Names bare bank charges from the order and receipt emails the sweep recorded.
-- A waiting order matches charges that still carry only the merchant's bare
-- name (description = merchant), dated 3 days before the order to 30 after:
-- one charge of the whole total, else two or three that add up to it. More
-- than one way to add up leaves it waiting. Matched charges take the order's
-- name. An order of two or more items also gets them as
-- norns_balance_transaction_items, priced only when one charge holds the whole
-- order and every price is known: tax and shipping spread in proportion, the
-- rounding cent on the largest. Never tags a tracker, never sets a category.
-- An order still waiting after 45 days expires.
declare
  today      date := (now() at time zone 'America/Los_Angeles')::date;
  o          norns_money_orders;
  ids        bigint[];
  n_combos   int;
  priced     boolean;
  sum_prices numeric;
  matched    jsonb := '[]'::jsonb;
  n_expired  int;
begin
  for o in select * from norns_money_orders where status = 'waiting' order by ordered_on, id loop
    ids := null;

    select array[t.id] into ids
      from norns_balance_transactions t
     where lower(t.description) = lower(o.merchant)
       and t.amount = o.total
       and t.date between o.ordered_on - 3 and o.ordered_on + 30
     order by abs(t.date - o.ordered_on), t.id
     limit 1;

    if ids is null then
      with c as (
        select t.id, t.amount
          from norns_balance_transactions t
         where lower(t.description) = lower(o.merchant)
           and sign(t.amount) = sign(o.total)
           and abs(t.amount) < abs(o.total)
           and t.date between o.ordered_on - 3 and o.ordered_on + 30
      ), combos as (
        select array[a.id, b.id] as ids
          from c a join c b on a.id < b.id
         where a.amount + b.amount = o.total
        union all
        select array[a.id, b.id, d.id]
          from c a join c b on a.id < b.id join c d on b.id < d.id
         where a.amount + b.amount + d.amount = o.total
      )
      select count(*), min(combos.ids) into n_combos, ids from combos;
      if n_combos <> 1 then ids := null; end if;
    end if;

    continue when ids is null;

    update norns_balance_transactions set description = o.name where id = any(ids);

    if jsonb_array_length(o.items) >= 2 then
      priced := cardinality(ids) = 1 and not exists (
        select 1 from jsonb_array_elements(o.items) x
         where coalesce((x ->> 'price')::numeric, 0) <= 0);
      sum_prices := case when priced then
        (select sum((x ->> 'price')::numeric) from jsonb_array_elements(o.items) x) end;

      insert into norns_balance_transaction_items (txn_id, name, amount)
      select tid, e.name,
             case when priced then e.share + case when e.rn = 1 then o.total - sum(e.share) over (partition by tid) else 0 end end
        from unnest(ids) tid,
             (select left(btrim(x ->> 'name'), 200) as name,
                     round(o.total * (x ->> 'price')::numeric / sum_prices, 2) as share,
                     row_number() over (order by (x ->> 'price')::numeric desc nulls last) as rn
                from jsonb_array_elements(o.items) x
               where coalesce(btrim(x ->> 'name'), '') <> '') e
       where not exists (select 1 from norns_balance_transaction_items i where i.txn_id = tid);
    end if;

    update norns_money_orders set status = 'matched', txn_ids = ids, matched_at = now() where id = o.id;
    matched := matched || jsonb_build_object('order', o.id, 'name', o.name, 'txns', to_jsonb(ids));
  end loop;

  update norns_money_orders set status = 'expired'
   where status = 'waiting' and ordered_on < today - 45;
  get diagnostics n_expired = row_count;

  return jsonb_build_object('matched', matched, 'expired', n_expired);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.duet_brief()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
-- Everything Duet's morning brief needs, worked out in code so the model only
-- reads a small result. Empty sections are left out, so a quiet day is {}.
-- Called by Duet through the Supabase connector (no signed-in user), so it is
-- not granted to anon or authenticated. Credits mirror draw() in app/balance.js
-- (same 14-day window, same cycle rules); change both together.
declare
  today date := (now() at time zone 'America/Los_Angeles')::date;
  uid uuid := coalesce(auth.uid(), norns_row_owner());
  out jsonb;
begin
  with
  needs as (
    select jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'text', t.text,
             'due', (t.due_at at time zone 'America/Los_Angeles')::date,
             'new', t.created_at > now() - interval '26 hours',
             'detail', left(t.detail, 400),
             'added', (t.created_at at time zone 'America/Los_Angeles')::date,
             'thread', t.gmail_thread_id)
           order by t.due_at nulls last, t.created_at) as v
    from norns_alerts_todos t
    where t.user_id = uid and t.list = 'requires_action'
      and t.done_at is null and t.cleared_at is null),
  todo as (
    select jsonb_object_agg(p, n) as v from (
      select coalesce(nullif(trim(substring(t.detail from '^Project: ([^|]+)')), ''), 'Other') as p, count(*) as n
      from norns_alerts_todos t
      where t.user_id = uid and t.list = 'todo' and t.done_at is null and t.cleared_at is null
      group by 1) s),
  todo_items as (
    -- every open To Do item, not just the counts, so Duet reads the same list he sees
    select jsonb_agg(jsonb_build_object('id', t.id,
             'project', coalesce(nullif(trim(substring(t.detail from '^Project: ([^|]+)')), ''), 'Other'),
             'text', t.text, 'detail', left(t.detail, 400),
             'added', (t.created_at at time zone 'America/Los_Angeles')::date)
           order by t.created_at) as v
    from norns_alerts_todos t
    where t.user_id = uid and t.list = 'todo' and t.done_at is null and t.cleared_at is null),
  parked as (
    select nullif(count(*), 0) as v from norns_alerts_todos t
    where t.user_id = uid and t.list = 'backlog' and t.done_at is null and t.cleared_at is null),
  finished as (
    -- crossed off since the last brief, so the snapshot shows what changed
    select jsonb_agg(jsonb_build_object('id', t.id, 'list', t.list, 'text', t.text)
           order by t.done_at) as v
    from norns_alerts_todos t
    where t.user_id = uid and t.list in ('todo', 'requires_action')
      and t.done_at > now() - interval '26 hours'),
  bills as (
    select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name, 'amount', b.amount,
             'due', b.due_on, 'days', b.due_on - today, 'repeat', b.repeat)
           order by b.due_on) as v
    from norns_alerts_bills b
    where b.user_id = uid and b.paid_at is null and b.due_on <= today + 30),
  apps as (
    select nullif(count(*), 0) as v from norns_alerts_job_events j
    where j.kind = 'application' and j.created_at > now() - interval '26 hours'),
  uncat as (
    select jsonb_agg(jsonb_build_object('description', u.description, 'txns', u.txns,
             'first_seen', u.first_seen, 'last_seen', u.last_seen)
           order by u.last_seen desc) as v
    from (select * from norns_balance_uncategorized order by last_seen desc limit 20) u),
  cyc as (
    select c.*,
           case c.period when 'monthly' then to_char(today, 'YYYY-MM')
                         when 'quarterly' then to_char(today, 'YYYY') || '-Q' || extract(quarter from today)
                         when 'semiannual' then to_char(today, 'YYYY') || '-H' || case when extract(month from today) <= 6 then 1 else 2 end
                         else to_char(today, 'YYYY') end as cycle,
           case c.period when 'monthly' then (date_trunc('month', today) + interval '1 month - 1 day')::date
                         when 'quarterly' then (date_trunc('quarter', today) + interval '3 months - 1 day')::date
                         when 'semiannual' then case when extract(month from today) <= 6
                                                     then make_date(extract(year from today)::int, 6, 30)
                                                     else make_date(extract(year from today)::int, 12, 31) end
                         else make_date(extract(year from today)::int, 12, 31) end as ends,
           case when c.period = 'monthly' then date_trunc('month', today)::date
                when c.period = 'quarterly' then date_trunc('quarter', today)::date
                when c.period = 'semiannual' then case when extract(month from today) <= 6
                                                       then make_date(extract(year from today)::int, 1, 1)
                                                       else make_date(extract(year from today)::int, 7, 1) end
                else date_trunc('year', today)::date end as starts,
           case when c.amount_december is not null and extract(month from today) = 12
                then c.amount_december else c.amount end::numeric as amt
    from norns_balance_credits c where c.user_id = uid),
  cred as (
    select k.*,
           least(k.amt, greatest(
             case when k.claimed_cycle = k.cycle
                    or (k.claimed_as_of is not null and k.claimed_as_of::date >= k.starts and k.claimed_as_of::date <= k.ends)
                  then coalesce(k.claimed, 0) else 0 end,
             coalesce((select sum(t.amount) from norns_balance_transactions t
                       join norns_balance_accounts a on a.id = t.account_id
                       where a.user_id = uid and a.bank = 'AmEx' and a.kind = 'credit' and a.name = k.card
                         and k.match is not null and t.amount > 0 and t.description ilike '%credit%'
                         and position(lower(k.match) in lower(t.description)) > 0
                         and t.date between k.starts and k.ends), 0))) as got
    from cyc k),
  credits as (
    select jsonb_agg(jsonb_build_object('name', r.name, 'card', r.card,
             'left', round(r.amt - r.got, 2), 'ends', r.ends, 'days', r.ends - today)
           order by r.ends, r.amt desc) as v
    from cred r
    where r.got < r.amt - 0.005 and r.ends - today <= 14 and r.remind is distinct from false
      and (r.expected_day is null or (r.got <= 0 and extract(day from today) > r.expected_day))),
  claims as (
    select jsonb_agg(jsonb_build_object('id', s.id, 'title', s.title, 'deadline', s.deadline,
             'payout', s.payout, 'status', s.status) order by s.deadline) as v
    from norns_alerts_settlements s
    where s.status in ('new', 'ask') and s.deadline between today and today + 14),
  jobs as (
    select jsonb_agg(jsonb_build_object('kind', j.kind, 'company', j.company, 'role', j.role)
           order by j.occurred_at) as v
    from norns_alerts_job_events j
    where j.kind <> 'application' and j.created_at > now() - interval '26 hours'),
  notices as (
    -- class action notices mail-extract flagged that have no settlement row yet;
    -- the settlements skill turns them into rows when he asks
    select jsonb_agg(jsonb_build_object('thread', x.thread_id, 'subject', x.subject,
             'sender', x.sender, 'sent', (x.sent_at at time zone 'America/Los_Angeles')::date)
           order by x.sent_at) as v
    from norns_mail_extractions x
    where x.status = 'done' and (x.result ->> 'class_action')::boolean
      and x.created_at > now() - interval '30 days'
      and not exists (select 1 from norns_alerts_settlements s where s.gmail_thread_id = x.thread_id)),
  probs as (
    select jsonb_agg(p) as v
    from jsonb_array_elements(norns_problems(today)) p
    where p ->> 'tag' <> 'Settlement')
  select jsonb_strip_nulls(jsonb_build_object(
           'date', today,
           'needs_you', (select v from needs),
           'todo_by_project', (select v from todo),
           'todo_items', (select v from todo_items),
           'backlog_count', (select v from parked),
           'done_since_last', (select v from finished),
           'bills_due', (select v from bills),
           'applications_sent', (select v from apps),
           'credits_ending', (select v from credits),
           'claim_deadlines', (select v from claims),
           'settlement_notices', (select v from notices),
           'job_replies', (select v from jobs),
           'uncategorized', (select nullif(count(*), 0) from norns_balance_uncategorized),
           'uncategorized_items', (select v from uncat),
           'problems', (select v from probs),
           'settlement_search_due', case when coalesce((select max(found_on) from norns_alerts_settlements), '1970-01-01') < today - 30
                                         then true end))
    into out;
  return out;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_anthropic_key()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select decrypted_secret from vault.decrypted_secrets where name = 'anthropic_api_key';
$function$
;

CREATE OR REPLACE FUNCTION public.engine_calendar_sync(c jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare r jsonb; keys text[] := '{}'; raised int := 0; cleared int := 0; n int;
begin
  for r in select jsonb_array_elements(coalesce(c -> 'invites', '[]'::jsonb)) loop
    continue when coalesce(r ->> 'key', '') = '';
    keys := keys || ('invite:' || (r ->> 'key'));
    insert into norns_alerts_todos (list, kind, text, detail, item_key, due_at, source)
    values ('requires_action', 'invite',
            left('Respond to ' || coalesce(nullif(btrim(r ->> 'title'), ''), 'an invite'), 300),
            left(to_char((r ->> 'start')::timestamptz at time zone 'America/Los_Angeles',
                         case when coalesce((r ->> 'all_day')::boolean, false) then 'Dy Mon FMDD' else 'Dy Mon FMDD, FMHH12:MI AM' end)
                 || ' on ' || coalesce(r ->> 'cal', 'his calendar'), 300),
            'invite:' || (r ->> 'key'), (r ->> 'start')::timestamptz, 'watch')
    on conflict (item_key) where item_key is not null do nothing;
    get diagnostics n = row_count; raised := raised + n;
  end loop;
  for r in select jsonb_array_elements(coalesce(c -> 'clashes', '[]'::jsonb)) loop
    continue when coalesce(r ->> 'key', '') = '';
    keys := keys || ('clash:' || (r ->> 'key'));
    insert into norns_alerts_todos (list, kind, text, detail, item_key, due_at, source)
    values ('requires_action', 'double_booking',
            left('Double booking: ' || coalesce(r ->> 'a', '?') || ' and ' || coalesce(r ->> 'b', '?'), 300),
            left(to_char((r ->> 'start')::timestamptz at time zone 'America/Los_Angeles', 'Dy Mon FMDD, FMHH12:MI AM'), 300),
            'clash:' || (r ->> 'key'), (r ->> 'start')::timestamptz, 'watch')
    on conflict (item_key) where item_key is not null do nothing;
    get diagnostics n = row_count; raised := raised + n;
  end loop;
  update norns_alerts_todos set cleared_at = now()
   where list = 'requires_action' and cleared_at is null and source = 'watch'
     and kind in ('invite', 'double_booking') and not (item_key = any(keys));
  get diagnostics cleared = row_count;
  return jsonb_build_object('raised', raised, 'cleared', cleared);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_cards_set(p_cards jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if jsonb_typeof(p_cards) <> 'array' or jsonb_array_length(p_cards) = 0 then
    raise exception 'send a non-empty array of cards' using errcode = '22023';
  end if;
  if octet_length(p_cards::text) > 262144 then
    raise exception 'card list over 256 KB' using errcode = '22023';
  end if;
  delete from norns_app_cards where id not in (select c ->> 'id' from jsonb_array_elements(p_cards) c);
  insert into norns_app_cards (id, kind, status, page, sort, type, version, title, blurb, source, template)
  select c ->> 'id', coalesce(c ->> 'kind', 'card'), coalesce(c ->> 'status', 'live'),
         c ->> 'page', coalesce((c ->> 'sort')::int, 0), c ->> 'type', c ->> 'version',
         c ->> 'title', c ->> 'blurb', c ->> 'source', c ->> 'template'
  from jsonb_array_elements(p_cards) c
  on conflict (id) do update set kind = excluded.kind, status = excluded.status,
    page = excluded.page, sort = excluded.sort, type = excluded.type,
    version = excluded.version, title = excluded.title, blurb = excluded.blurb,
    source = excluded.source, template = excluded.template, updated_at = now();
  return jsonb_array_length(p_cards);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_extract_apply(e norns_mail_extractions)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare r jsonb; i int := 0; nr int; tf text; topic text;
begin
  topic := case when e.label in ('Jobs', 'Money', 'Save') then e.label end;
  for r in select jsonb_array_elements(coalesce(e.result -> 'todos', '[]'::jsonb)) loop
    continue when r ->> 'kind' not in ('mail', 'bill', 'interview', 'no_time', 'subscription');
    tf := case r ->> 'kind' when 'mail' then null when 'bill' then 'Money' when 'interview' then 'Jobs' else topic end;
    update norns_alerts_todos
       set kind = r ->> 'kind', text = left(r ->> 'text', 300), detail = left(r ->> 'detail', 300),
           item_key = (r ->> 'kind') || ':' || e.msg_id, file_to = tf,
           due_at = nullif(r ->> 'due_at', '')::timestamptz
     where id = (select w.id from norns_alerts_todos w
                  where w.source = 'watch' and w.list = 'requires_action' and w.item_key like 'watch:%'
                    and w.cleared_at is null and w.done_at is null and w.gmail_thread_id = e.thread_id
                  order by w.id limit 1);
    get diagnostics nr = row_count;
    if nr = 0 then
      insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id, file_to, due_at, source)
      values ('requires_action', r ->> 'kind', left(r ->> 'text', 300), left(r ->> 'detail', 300),
              (r ->> 'kind') || ':' || e.msg_id, e.thread_id, tf, nullif(r ->> 'due_at', '')::timestamptz, 'watch')
      on conflict (item_key) where item_key is not null do nothing;
      get diagnostics nr = row_count;
      if nr > 0 then
        insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
        values (e.thread_id, array_remove(array['Requires Action', 'INBOX', topic], null), '{}', false);
      end if;
    end if;
  end loop;

  for r in select jsonb_array_elements(coalesce(e.result -> 'deliveries', '[]'::jsonb)) loop
    continue when r ->> 'status' not in ('shipped', 'out_for_delivery', 'delivered', 'delayed', 'returned')
               or coalesce(btrim(r ->> 'merchant'), '') = '';
    perform accountant_delivery_upsert(r, e.thread_id);
  end loop;

  for r in select jsonb_array_elements(coalesce(e.result -> 'orders', '[]'::jsonb)) loop
    insert into norns_money_orders (merchant, name, total, ordered_on, items, order_ref, gmail_thread_id)
    values (r ->> 'merchant', left(r ->> 'name', 80), (r ->> 'total')::numeric, (r ->> 'ordered_on')::date,
            coalesce(r -> 'items', '[]'::jsonb), nullif(r ->> 'order_ref', ''), e.thread_id)
    on conflict (lower(merchant), coalesce(order_ref, gmail_thread_id, ''), total) do nothing;
  end loop;

  for r in select jsonb_array_elements(coalesce(e.result -> 'job_events', '[]'::jsonb)) loop
    continue when r ->> 'kind' = 'application' and exists (
      select 1 from norns_alerts_job_events j
       where j.kind = 'application' and lower(j.company) = lower(r ->> 'company')
         and coalesce(lower(j.role), '') = coalesce(lower(r ->> 'role'), '')
         and j.occurred_at > now() - interval '120 days');
    if r ->> 'kind' = 'rejection' and not exists (
      select 1 from norns_alerts_job_events j
       where j.kind = 'application' and lower(j.company) = lower(r ->> 'company')
         and coalesce(lower(j.role), '') = coalesce(lower(r ->> 'role'), '')) then
      insert into norns_alerts_job_events (gmail_thread_id, kind, company, role, occurred_at, note)
      values (e.thread_id, 'application', r ->> 'company', nullif(r ->> 'role', ''), coalesce(e.sent_at, now()), 'dated by its rejection')
      on conflict (gmail_thread_id, kind, (coalesce(role, ''))) do nothing;
    end if;
    insert into norns_alerts_job_events (gmail_thread_id, kind, company, role, occurred_at, note)
    values (e.thread_id, r ->> 'kind', r ->> 'company', nullif(r ->> 'role', ''), coalesce(e.sent_at, now()), null)
    on conflict (gmail_thread_id, kind, (coalesce(role, ''))) do nothing;
  end loop;

  for r in select jsonb_array_elements(coalesce(e.result -> 'events', '[]'::jsonb)) loop
    i := i + 1;
    continue when r ->> 'calendar' not in ('Work', 'Holiday', 'Health', 'Claude', 'Family');
    if e.auth = 'pass' and e.known_sender then
      insert into norns_mail_actions (kind, key, payload, msg_id, thread_id, file_to)
      values ('event', 'mail:' || e.msg_id || ':' || i,
              jsonb_build_object('title', left(r ->> 'title', 100), 'calendar', r ->> 'calendar',
                                 'start', r ->> 'start', 'end', r ->> 'end', 'location', left(r ->> 'location', 120)),
              e.msg_id, e.thread_id, topic)
      on conflict (key) do nothing;
    else
      insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id, source)
      values ('requires_action', 'mail', left('Add to calendar? ' || (r ->> 'title'), 300),
              left(to_char((r ->> 'start')::timestamptz at time zone 'America/Los_Angeles', 'Dy Mon FMDD, FMHH12:MI AM')
                   || ' on ' || (r ->> 'calendar') || '. Not added: '
                   || case when e.known_sender then 'the email failed its sender check' else 'a sender it has not seen before' end, 300),
              'event?:' || e.msg_id || ':' || i, e.thread_id, 'watch')
      on conflict (item_key) where item_key is not null do nothing;
      get diagnostics nr = row_count;
      if nr > 0 then
        insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
        values (e.thread_id, array_remove(array['Requires Action', 'INBOX', topic], null), '{}', false);
      end if;
    end if;
  end loop;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_extract_claim(p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare w norns_mail_watch; spent numeric; out jsonb;
begin
  select * into w from norns_mail_watch where id = 1;
  select coalesce(sum(cost_usd), 0) into spent from norns_run_api_usage
   where at >= date_trunc('month', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  if w.extract_mode = 'off' or w.api_cap_usd - spent <= 0.01 then
    return jsonb_build_object('budget', w.api_cap_usd - spent, 'rows', '[]'::jsonb);
  end if;
  with picked as (
    select msg_id from norns_mail_extractions
     where status = 'pending' and tries < 3
       and (claimed_at is null or claimed_at < now() - interval '15 minutes')
     order by created_at limit least(greatest(coalesce(p_limit, 10), 1), 25)
     for update skip locked
  ), upd as (
    update norns_mail_extractions e set claimed_at = now(), tries = e.tries + 1
      from picked where e.msg_id = picked.msg_id
    returning e.msg_id, e.thread_id, e.sender, e.sender_name, e.subject, e.body, e.sent_at, e.label
  )
  select coalesce(jsonb_agg(to_jsonb(upd)), '[]'::jsonb) into out from upd;
  return jsonb_build_object('budget', w.api_cap_usd - spent, 'rows', out);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_extract_enqueue(p jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare w norns_mail_watch; m jsonb; r norns_mail_rules; n int := 0;
begin
  select * into w from norns_mail_watch where id = 1;
  if w.extract_mode = 'off' then return 0; end if;
  for m in select jsonb_array_elements(coalesce(p -> 'messages', '[]'::jsonb)) loop
    continue when coalesce(m ->> 'label', '') in ('', 'Junk', 'Spam', 'Trash') or coalesce(m ->> 'body', '') = '';
    r := engine_mail_match(m ->> 'from', m ->> 'subject');
    insert into norns_mail_extractions (msg_id, thread_id, sender, sender_name, subject, body, sent_at, auth, label, known_sender)
    values (m ->> 'msg_id', m ->> 'thread_id', lower(m ->> 'from'), m ->> 'name', left(m ->> 'subject', 300),
            left(m ->> 'body', 4000), nullif(m ->> 'date', '')::timestamptz,
            case when m ->> 'auth' in ('pass', 'fail', 'none') then m ->> 'auth' end, m ->> 'label',
            r.id is not null and (r.source in ('seed', 'taught')
                                  or (r.source = 'learned' and r.created_at < now() - interval '14 days')))
    on conflict (msg_id) do nothing;
    if found then n := n + 1; end if;
  end loop;
  return n;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_extract_parity(p_days integer DEFAULT 14)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  with x as (
    select * from norns_mail_extractions where status = 'done' and created_at >= now() - make_interval(days => p_days)
  ), th as (select distinct thread_id t from x),
  ra_s as (select distinct gmail_thread_id t from norns_alerts_todos
            where source = 'sweep' and kind in ('mail', 'bill', 'interview', 'no_time', 'subscription')
              and gmail_thread_id in (select t from th) and created_at >= now() - make_interval(days => p_days)),
  ra_x as (select distinct thread_id t from x where jsonb_array_length(coalesce(result -> 'todos', '[]'::jsonb)) > 0),
  ev_s as (select distinct gmail_thread_id t from norns_alerts_todos
            where source = 'sweep' and kind = 'event_added'
              and gmail_thread_id in (select t from th) and created_at >= now() - make_interval(days => p_days)),
  ev_x as (select distinct thread_id t from x where jsonb_array_length(coalesce(result -> 'events', '[]'::jsonb)) > 0),
  or_s as (select gmail_thread_id t, total from norns_money_orders
            where gmail_thread_id in (select t from th) and created_at >= now() - make_interval(days => p_days)),
  or_x as (select x.thread_id t, (o ->> 'total')::numeric total from x, jsonb_array_elements(coalesce(x.result -> 'orders', '[]'::jsonb)) o),
  jb_s as (select distinct gmail_thread_id t, kind from norns_alerts_job_events
            where gmail_thread_id in (select t from th) and created_at >= now() - make_interval(days => p_days)),
  jb_x as (select distinct x.thread_id t, j ->> 'kind' kind from x, jsonb_array_elements(coalesce(x.result -> 'job_events', '[]'::jsonb)) j)
  select jsonb_build_object(
    'days', p_days,
    'messages', (select count(*) from x),
    'threads', (select count(*) from th),
    'auth', (select coalesce(jsonb_object_agg(a, n), '{}'::jsonb) from (select coalesce(auth, 'none') a, count(*) n from x group by 1) z),
    'with_problems', (select count(*) from x where jsonb_array_length(coalesce(problems, '[]'::jsonb)) > 0),
    'failed_or_expired', (select count(*) from norns_mail_extractions
                          where status in ('failed', 'expired') and created_at >= now() - make_interval(days => p_days)),
    'requires_action', jsonb_build_object(
      'sweep', (select count(*) from ra_s), 'extract', (select count(*) from ra_x),
      'both', (select count(*) from ra_s join ra_x using (t)),
      'missed', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t from ra_s except select t from ra_x) m),
      'extra', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t from ra_x except select t from ra_s) m)),
    'events', jsonb_build_object(
      'sweep', (select count(*) from ev_s), 'extract', (select count(*) from ev_x),
      'both', (select count(*) from ev_s join ev_x using (t)),
      'missed', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t from ev_s except select t from ev_x) m),
      'extra', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t from ev_x except select t from ev_s) m)),
    'orders', jsonb_build_object(
      'sweep', (select count(*) from or_s), 'extract', (select count(*) from or_x),
      'same_total', (select count(*) from (select t, total from or_s intersect select t, total from or_x) m),
      'missed', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t from or_s except select t from or_x) m)),
    'job_events', jsonb_build_object(
      'sweep', (select count(*) from jb_s), 'extract', (select count(*) from jb_x),
      'both', (select count(*) from jb_s join jb_x using (t, kind)),
      'missed', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (select t, kind from jb_s except select t, kind from jb_x) m)),
    'cost_usd', (select coalesce(sum(cost_usd), 0) from norns_run_api_usage
                 where purpose = 'extract' and at >= now() - make_interval(days => p_days)));
$function$
;

CREATE OR REPLACE FUNCTION public.engine_extract_record(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare x jsonb; e norns_mail_extractions; w norns_mail_watch; n int := 0; applied int := 0; failed int := 0;
begin
  select * into w from norns_mail_watch where id = 1;
  for x in select jsonb_array_elements(coalesce(p -> 'usage', '[]'::jsonb)) loop
    insert into norns_run_api_usage (model, input_tokens, output_tokens, cost_usd, msg_id, purpose)
    values (x ->> 'model', (x ->> 'input_tokens')::int, (x ->> 'output_tokens')::int, (x ->> 'cost_usd')::numeric,
            x ->> 'msg_id', 'extract');
  end loop;
  for x in select jsonb_array_elements(coalesce(p -> 'results', '[]'::jsonb)) loop
    if coalesce((x ->> 'ok')::boolean, false) then
      update norns_mail_extractions
         set status = 'done', result = x -> 'result', problems = coalesce(x -> 'problems', '[]'::jsonb),
             error = null, mode = case when w.extract_mode = 'live' then 'live' else 'shadow' end, done_at = now()
       where msg_id = x ->> 'msg_id' and status = 'pending'
      returning * into e;
      if found then
        n := n + 1;
        if w.extract_mode = 'live' and jsonb_typeof(e.result) = 'object' then
          begin
            perform engine_extract_apply(e);
            applied := applied + 1;
          exception when others then
            update norns_mail_extractions set problems = coalesce(problems, '[]'::jsonb) || to_jsonb('not written: ' || sqlerrm)
             where msg_id = e.msg_id;
          end;
        end if;
      end if;
    else
      update norns_mail_extractions set error = left(x ->> 'error', 300) where msg_id = x ->> 'msg_id';
      failed := failed + 1;
    end if;
  end loop;
  return jsonb_build_object('extracted', n, 'applied', applied, 'failed', failed);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.norns_housekeeping()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare o jsonb := jsonb_build_object('at', now()); n int;
begin
  begin o := o || jsonb_build_object('orders', accountant_match_orders());
  exception when others then o := o || jsonb_build_object('orders_error', sqlerrm); end;
  begin o := o || jsonb_build_object('retention', engine_prune());
  exception when others then o := o || jsonb_build_object('retention_error', sqlerrm); end;
  begin o := o || jsonb_build_object('learned', engine_mail_learn_from_sweep());
  exception when others then o := o || jsonb_build_object('learned_error', sqlerrm); end;
  begin o := o || jsonb_build_object('settled_rules', engine_mail_settle_rules());
  exception when others then o := o || jsonb_build_object('settled_error', sqlerrm); end;

  update norns_mail_extractions set status = 'failed'
   where status = 'pending' and tries >= 3 and claimed_at < now() - interval '1 hour';
  update norns_mail_extractions set status = 'expired'
   where status = 'pending' and created_at < now() - interval '3 days';
  -- To Do rows he crossed off yesterday or before
  update norns_alerts_todos set cleared_at = now()
   where list in ('todo', 'backlog') and done_at is not null and cleared_at is null
     and done_at < now() - interval '12 hours';
  get diagnostics n = row_count;
  o := o || jsonb_build_object('todos_cleared', n);

  update norns_mail_watch set housekeeping = o where id = 1;
  return o;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_mail_learn_from_sweep()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n int;
begin
  with mapped as (
    select d.sender,
           case when l.action in ('trashed','blocked') then null  -- nothing is learned as trash since 2026-11-11
                when l.label in ('Save/Jobs','Jobs') then 'Jobs'
                when l.label in ('Money','Money/Out','Money/In','Money Out','Money In','Bills') then 'Money'
                when l.label in ('Reading','Save/Newsletters','Newsletters') then null
                when l.label in ('Family','Save/Family') then 'Family'
                when l.label = 'People' then 'Save'
                when l.label = 'Deliveries' then 'Deliveries'
                when l.label in ('Housing','Wedding','Save') then 'Save' end as label
      from norns_mail_log l
      join norns_alerts_mail_decisions d on d.thread_id = l.gmail_thread_id
     where d.sender like '%@%' and d.rule_id is null
  ), agreed as (
    select sender, min(label) label from mapped
     where label is not null group by sender
    having count(*) >= 2 and count(distinct label) = 1
  )
  insert into norns_mail_rules (kind, pattern, label, push, source, note)
  select 'sender', a.sender, a.label, 'quiet', 'learned', 'from the 10am sweep'
    from agreed a
  on conflict (kind, pattern) do nothing;
  get diagnostics n = row_count;
  delete from norns_alerts_mail_decisions where created_at < now() - interval '90 days';
  delete from norns_run_api_usage where at < now() - interval '400 days';
  update norns_mail_watch set learned_at = now() where id = 1;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.engine_mail_match(p_sender text, p_subject text)
 RETURNS norns_mail_rules
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select r.* from norns_mail_rules r
   where (r.kind = 'sender' and r.pattern = lower(p_sender))
      or (r.kind = 'domain' and (split_part(lower(p_sender), '@', 2) = r.pattern
                                 or split_part(lower(p_sender), '@', 2) like '%.' || r.pattern))
      or (r.kind = 'subject' and coalesce(p_subject, '') ~* r.pattern)
   order by case r.kind when 'sender' then 0 when 'domain' then 1 else 2 end, length(r.pattern) desc
   limit 1;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_mail_settle_rules()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n int;
begin
  update norns_mail_rules r
     set judge = false, note = left(coalesce(r.note || ' · ', '') || 'settled ' || current_date || ': last 5 model calls agreed', 300)
   where r.judge and r.kind = 'sender' and r.source <> 'taught' and r.label in ('Trash', 'Reading')
     and (select count(*) filter (where z.label = r.label and z.push = 'quiet')
            from (select d.label, d.push from norns_alerts_mail_decisions d
                   where d.rule_id = r.id and d.decided_by = 'haiku'
                   order by d.created_at desc limit 5) z) = 5;
  get diagnostics n = row_count;
  return n;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_note_done(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare d jsonb; a jsonb; t norns_alerts_todos; s text; n int := 0; failed int := 0; tries int;
begin
  for d in select jsonb_array_elements(coalesce(p -> 'done', '[]'::jsonb)) loop
    select * into t from norns_alerts_todos where id = (d ->> 'id')::bigint;
    continue when t.id is null or t.note_processed_at is not null;
    if jsonb_typeof(d -> 'usage') = 'object' then
      insert into norns_run_api_usage (model, input_tokens, output_tokens, cost_usd, msg_id, purpose)
      values (d -> 'usage' ->> 'model', (d -> 'usage' ->> 'input_tokens')::int, (d -> 'usage' ->> 'output_tokens')::int,
              (d -> 'usage' ->> 'cost_usd')::numeric, null, 'note');
    end if;
    if not coalesce((d ->> 'ok')::boolean, false) then
      tries := coalesce((t.note_result ->> 'tries')::int, 0) + 1;
      update norns_alerts_todos
         set note_result = jsonb_build_object('tries', tries, 'error', left(d ->> 'error', 300)),
             note_claimed_at = null,
             note_processed_at = case when tries >= 3 then now() end
       where id = t.id;
      if tries >= 3 then
        insert into norns_alerts_todos (list, text) values ('todo', left('Ask Claude: ' || t.note, 300));
      end if;
      failed := failed + 1;
      continue;
    end if;
    a := d -> 'act';
    begin
      case a ->> 'action'
        when 'todo' then
          insert into norns_alerts_todos (list, text) values ('todo', left(a ->> 'text', 300));
        when 'chat' then
          insert into norns_alerts_todos (list, text) values ('todo', left(coalesce(nullif(a ->> 'text', ''), 'Ask Claude: ' || t.note), 300));
        when 'rule' then
          select dd.sender into s from norns_alerts_mail_decisions dd
           where dd.msg_id = split_part(coalesce(t.item_key, ''), ':', 2) limit 1;
          -- a Spam tap means Spam; a note never softens it
          if t.verdict = 'spam' then a := a || '{"label": "Spam", "push": "quiet"}'::jsonb; end if;
          if s is null or position('@' in s) = 0
             or a ->> 'label' not in ('Requires Action', 'Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries', 'Spam') then
            insert into norns_alerts_todos (list, text) values ('todo', left('Ask Claude: ' || t.note, 300));
          else
            insert into norns_mail_rules (kind, pattern, label, push, judge, source, note)
            values ('sender', lower(s), a ->> 'label',
                    case when a ->> 'label' = 'Spam' or a ->> 'push' not in ('push', 'highlight', 'quiet') then 'quiet' else a ->> 'push' end,
                    a ->> 'label' = 'Requires Action', 'taught', left(t.note, 300))
            on conflict (kind, pattern) do update
              set label = excluded.label, push = excluded.push, judge = excluded.judge,
                  source = 'taught', note = excluded.note;
          end if;
        when 'event' then
          if a ->> 'calendar' not in ('Work', 'Holiday', 'Health', 'Claude', 'Family')
             or (a ->> 'start')::timestamptz is null or (a ->> 'end')::timestamptz <= (a ->> 'start')::timestamptz then
            raise exception 'bad event';
          end if;
          insert into norns_mail_actions (kind, key, payload, thread_id)
          values ('event', 'note:' || t.id,
                  jsonb_build_object('title', left(a ->> 'title', 100), 'calendar', a ->> 'calendar',
                                     'start', a ->> 'start', 'end', a ->> 'end'),
                  t.gmail_thread_id)
          on conflict (key) do nothing;
        else
          null; -- none: the note only describes the mail; it stays on the row as a hint
      end case;
      update norns_alerts_todos set note_processed_at = now(), note_result = a where id = t.id;
      n := n + 1;
    exception when others then
      update norns_alerts_todos
         set note_processed_at = now(), note_result = jsonb_build_object('tries', 3, 'error', left(sqlerrm, 300))
       where id = t.id;
      insert into norns_alerts_todos (list, text) values ('todo', left('Ask Claude: ' || t.note, 300));
      failed := failed + 1;
    end;
  end loop;
  return jsonb_build_object('done', n, 'failed', failed);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_notes_claim(p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare out jsonb; w norns_mail_watch; spent numeric;
begin
  select * into w from norns_mail_watch where id = 1;
  select coalesce(sum(cost_usd), 0) into spent from norns_run_api_usage
   where at >= date_trunc('month', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  if w.api_cap_usd - spent <= 0.01 then return '[]'::jsonb; end if;
  with picked as (
    select id from norns_alerts_todos
     where list = 'requires_action' and note is not null and done_at is not null and note_processed_at is null
       and coalesce((note_result ->> 'tries')::int, 0) < 3
       and (note_claimed_at is null or note_claimed_at < now() - interval '15 minutes')
     order by done_at limit least(greatest(coalesce(p_limit, 5), 1), 10)
     for update skip locked
  ), upd as (
    update norns_alerts_todos t set note_claimed_at = now() from picked where t.id = picked.id
    returning t.id, t.note, t.verdict, t.text, t.detail, t.item_key
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'note', u.note, 'verdict', u.verdict, 'text', u.text, 'detail', u.detail,
           'sender', (select d.sender from norns_alerts_mail_decisions d
                       where d.msg_id = split_part(coalesce(u.item_key, ''), ':', 2) limit 1))), '[]'::jsonb)
    into out from upd u;
  return out;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_prune()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  logs_deleted  int;
  mail_deleted  int;
  todos_deleted int;
  db_bytes      bigint;
begin
  delete from norns_run_logs where started_at < now() - interval '90 days';
  get diagnostics logs_deleted = row_count;

  delete from norns_mail_log where acted_at < now() - interval '90 days';
  get diagnostics mail_deleted = row_count;

  -- a cleared row is kept for 90 days so the sweep does not raise the same
  -- thing again the next night; its item_key is what it checks
  delete from norns_alerts_todos where cleared_at < now() - interval '90 days';
  get diagnostics todos_deleted = row_count;

  -- Gmail work the watch script finished a month ago is history no one reads
  delete from norns_mail_queue where applied_at < now() - interval '30 days';
  delete from norns_mail_actions where applied_at < now() - interval '30 days';

  -- email bodies read for extraction are kept 14 days for checking, the answer 90
  update norns_mail_extractions set body = '' where body <> '' and status <> 'pending' and created_at < now() - interval '14 days';
  delete from norns_mail_extractions where created_at < now() - interval '90 days';

  select pg_database_size(current_database()) into db_bytes;

  return jsonb_build_object(
    'logs_deleted',  logs_deleted,
    'mail_deleted',  mail_deleted,
    'todos_deleted', todos_deleted,
    'db_bytes',      db_bytes,
    'db_pretty',     pg_size_pretty(db_bytes),
    'over_threshold', db_bytes > 350 * 1024 * 1024
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_spam_learn(p_sender text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare s text := lower(btrim(coalesce(p_sender, '')));
begin
  if position('@' in s) = 0 then return false; end if;
  if exists (select 1 from norns_alerts_mail_decisions d
              where d.sender = s and d.created_at > now() - interval '90 days'
                and (d.verdict = 'not_spam'
                     or (d.verdict is null and d.label not in ('Junk', 'Spam', 'Trash', 'Inbox')))) then
    return false;
  end if;
  insert into norns_mail_rules (kind, pattern, label, push, judge, source, note)
  values ('sender', s, 'Spam', 'quiet', false, 'taught', 'marked spam on the page')
  on conflict (kind, pattern) do update
    set label = 'Spam', push = 'quiet', judge = false, source = 'taught', note = excluded.note;
  return true;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_vapid()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select jsonb_build_object('public', (select vapid_public from norns_mail_watch where id = 1),
    'private', (select decrypted_secret from vault.decrypted_secrets where name = 'vapid_private'));
$function$
;

CREATE OR REPLACE FUNCTION public.engine_vapid_set(p_public text, p_private text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if exists (select 1 from vault.secrets where name = 'vapid_private') then
    raise exception 'push keys already exist';
  end if;
  perform vault.create_secret(p_private, 'vapid_private', 'Web Push private key for mail watch');
  update norns_mail_watch set vapid_public = p_public where id = 1;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_decide(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  m jsonb; r norns_mail_rules; w norns_mail_watch;
  decided jsonb := '[]'::jsonb; ask jsonb := '[]'::jsonb; d jsonb;
  spent numeric;
begin
  select * into w from norns_mail_watch where id = 1;
  select coalesce(sum(cost_usd), 0) into spent from norns_run_api_usage
   where at >= date_trunc('month', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  for m in select jsonb_array_elements(coalesce(p -> 'messages', '[]'::jsonb)) loop
    continue when exists (select 1 from norns_alerts_mail_decisions where msg_id = m ->> 'msg_id');
    r := engine_mail_match(m ->> 'from', m ->> 'subject');
    if r.id is not null then
      update norns_mail_rules set hits = hits + 1, last_hit = now() where id = r.id;
    end if;
    if r.id is not null and not r.judge then
      -- Spam is always quiet: nothing sent to Spam pushes or becomes a highlight.
      if r.label in ('Spam', 'Trash') then r.push := 'quiet'; end if;
      insert into norns_alerts_mail_decisions (msg_id, thread_id, sender, sender_name, subject, rule_id, label, push, highlight, decided_by, mode)
      values (m ->> 'msg_id', m ->> 'thread_id', lower(m ->> 'from'), m ->> 'name', left(m ->> 'subject', 300), r.id, r.label, r.push,
              case when r.push = 'highlight' then left(coalesce(nullif(m ->> 'name', ''), m ->> 'from') || ': ' || coalesce(m ->> 'subject', ''), 140) end,
              'rule', w.mode)
      on conflict (msg_id) do nothing;
      decided := decided || jsonb_build_object('msg_id', m ->> 'msg_id', 'thread_id', m ->> 'thread_id', 'label', r.label, 'push', r.push);
    else
      ask := ask || (m || jsonb_build_object('rule_id', r.id, 'rule_label', r.label, 'rule_push', r.push));
    end if;
  end loop;
  return jsonb_build_object('mode', w.mode, 'spent', spent, 'cap', w.api_cap_usd, 'decided', decided, 'ask', ask,
    -- his last 30 answers on the Spam check sheet, which the model reads as examples
    'examples', coalesce((select jsonb_agg(jsonb_build_object('from', e.sender, 'subject', e.subject,
                                                              'verdict', e.verdict, 'topic', e.topic))
                            from (select sender, subject, verdict, topic from norns_alerts_mail_decisions
                                   where verdict is not null order by verdict_at desc limit 30) e), '[]'::jsonb));
end $function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_key_ok(p_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select coalesce(p_key, '') <> ''
     and exists (select 1 from vault.decrypted_secrets
                  where name = 'mail_watch_key' and decrypted_secret = p_key);
$function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_pull()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare w norns_mail_watch;
begin
  update norns_alerts_todos set cleared_at = now()
   where list = 'requires_action' and done_at is not null and cleared_at is null
     and gmail_thread_id is null;

  insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash, spam, todo_id)
  -- "Save" files to where the sorter put the thread (Jobs, Housing, ...), else Save.
  -- Mail the sorter put on Requires Action files to its topic.
  select t.gmail_thread_id,
         case when t.file_to in ('Spam', 'Trash') then '{}'::text[]
              when t.file_to = 'Save' and t.item_key like 'job:%' then array['Jobs']
              when coalesce(t.file_to, 'Save') = 'Save' and t.kind in ('mail', 'draft') then array[coalesce(
                (select coalesce(case when d.label in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') then d.label end,
                                 case when d.topic in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') then d.topic end)
                   from norns_alerts_mail_decisions d
                  where d.thread_id = t.gmail_thread_id
                    and (d.label in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') or d.topic in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries'))
                  order by d.created_at desc limit 1), 'Save')]
              -- Housing, Wedding and Reading folded into Save on 2026-11-11
              when t.file_to in ('Housing', 'Wedding', 'Reading') then array['Save']
              when t.file_to is not null then array[t.file_to]
              else '{}'::text[] end,
         array['Requires Action', 'INBOX'],
         -- coalesce: a row with no file_to (an event for the family's mail) used to
         -- make this null and stop every row's filing
         false,
         -- Spam (Trash on rows from before 2026-11-11) moves the thread to Gmail Spam
         coalesce(t.file_to in ('Spam', 'Trash') and t.kind in ('mail', 'draft'), false),
         t.id
    from norns_alerts_todos t
   where t.list = 'requires_action' and t.done_at is not null and t.cleared_at is null
     and t.gmail_thread_id is not null
     and not exists (select 1 from norns_mail_queue q where q.todo_id = t.id);

  select * into w from norns_mail_watch where id = 1;
  if w.learned_at is null or w.learned_at < now() - interval '1 day' then
    perform engine_mail_learn_from_sweep();
  end if;
  return jsonb_build_object(
    'after', w.after_ts,
    'mode', w.mode,
    'calendar_checks', w.calendar_checks,
    'alert_domains', to_jsonb(w.alert_domains),
    'self', to_jsonb(w.self_addresses),
    -- nothing is blocked since 2026-11-11; the key stays for an older script
    'blocked', '[]'::jsonb,
    -- threads he has had moved to Gmail Spam in the last 3 weeks: the script looks for them back in the inbox
    'spammed', coalesce((select jsonb_agg(distinct q.gmail_thread_id) from norns_mail_queue q
                          where q.spam and q.applied_at > now() - interval '21 days'), '[]'::jsonb),
    'actions', coalesce((select jsonb_agg(jsonb_build_object('id', q.id, 'thread', q.gmail_thread_id,
                           'add', q.add_labels, 'remove', q.remove_labels, 'trash', q.trash, 'spam', q.spam) order by q.id)
                          from norns_mail_queue q where q.applied_at is null and q.tries < 5), '[]'::jsonb),
    -- calendar events to create, each once
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'key', a.key, 'payload', a.payload) order by a.id)
                         from norns_mail_actions a where a.applied_at is null and a.tries < 5), '[]'::jsonb),
    -- open mail rows an hour old or more, for the hourly "did he file it himself" check
    'open_rows', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'thread', t.gmail_thread_id, 'draft', t.gmail_draft_id))
                            from norns_alerts_todos t
                           where t.list = 'requires_action' and t.cleared_at is null and t.done_at is null
                             and t.kind not in ('event_added', 'invite', 'double_booking')
                             and (t.gmail_thread_id is not null or t.gmail_draft_id is not null)
                             and t.created_at < now() - interval '1 hour'), '[]'::jsonb));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_push(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  r jsonb; tid bigint; n_applied int := 0; n_failed int := 0; n_events int := 0; n_gone int := 0;
  pushes jsonb := '[]'::jsonb; err text := nullif(p ->> 'error', ''); a norns_mail_actions;
  w norns_mail_watch; cal jsonb; card_on boolean;
begin
  select * into w from norns_mail_watch where id = 1;
  -- Only an active Requires Action card may push or badge: one on a page in
  -- somebody's saved layout, or no saved layout at all (the default has it).
  card_on := not exists (select 1 from norns_app_layouts)
    or exists (select 1 from norns_app_layouts
                where jsonb_path_exists(layout, '$.pages[*].slots[*].w[*] ? (@.t == "alerts.action")'));
  for r in select jsonb_array_elements(coalesce(p -> 'applied', '[]'::jsonb)) loop
    if coalesce((r ->> 'ok')::boolean, false) then
      update norns_mail_queue set applied_at = now(), error = null
       where id = (r ->> 'id')::bigint and applied_at is null returning todo_id into tid;
      if tid is not null then
        update norns_alerts_todos set cleared_at = now() where id = tid and cleared_at is null;
      end if;
      n_applied := n_applied + 1;
    else
      update norns_mail_queue set tries = tries + 1, error = left(r ->> 'error', 300)
       where id = (r ->> 'id')::bigint;
      n_failed := n_failed + 1;
    end if;
  end loop;

  -- calendar events the script made: each gets an Event added row
  for r in select jsonb_array_elements(coalesce(p -> 'events', '[]'::jsonb)) loop
    if coalesce((r ->> 'ok')::boolean, false) then
      update norns_mail_actions set applied_at = now(), error = null,
             result = jsonb_build_object('event_id', r ->> 'event_id')
       where id = (r ->> 'id')::bigint and applied_at is null returning * into a;
      if found then
        n_events := n_events + 1;
        insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id, calendar_event_id, file_to, source)
        values ('requires_action', 'event_added', left('Added: ' || coalesce(a.payload ->> 'title', 'event'), 300),
                left(to_char((a.payload ->> 'start')::timestamptz at time zone 'America/Los_Angeles', 'Dy Mon FMDD, FMHH12:MI AM')
                     || ' on ' || coalesce(a.payload ->> 'calendar', 'his calendar'), 300),
                'event:' || a.key, a.thread_id, r ->> 'event_id', a.file_to, 'watch')
        on conflict (item_key) where item_key is not null do nothing;
      end if;
    else
      update norns_mail_actions set tries = tries + 1, error = left(r ->> 'error', 300)
       where id = (r ->> 'id')::bigint and applied_at is null;
    end if;
  end loop;

  -- rows he dealt with in Gmail: the thread lost Requires Action, or the draft is gone
  update norns_alerts_todos set cleared_at = now()
   where list = 'requires_action' and cleared_at is null and done_at is null
     and id in (select jsonb_array_elements_text(coalesce(p -> 'gone', '[]'::jsonb))::bigint);
  get diagnostics n_gone = row_count;

  if w.calendar_checks and jsonb_typeof(p -> 'calendar') = 'object' then
    cal := engine_calendar_sync(p -> 'calendar');
  end if;

  for r in select jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    tid := null;
    insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id, source)
    values ('requires_action', 'mail',
            left(coalesce(nullif(r ->> 'name', ''), r ->> 'from') || ': '
                 || coalesce(nullif(r ->> 'subject', ''), '(no subject)'), 300),
            left(coalesce(r ->> 'reason', '') || coalesce(' · ' || nullif(r ->> 'snippet', ''), ''), 300),
            'watch:' || (r ->> 'msg_id'), r ->> 'thread_id', 'watch')
    on conflict (item_key) where item_key is not null do nothing
    returning id into tid;
    -- every new row; the edge function decides which of them push
    if tid is not null then
      pushes := pushes || jsonb_build_object(
        'title', left(coalesce(nullif(r ->> 'name', ''), r ->> 'from'), 80),
        'body', left(coalesce(nullif(r ->> 'subject', ''), r ->> 'reason'), 160),
        'tag', 'thread-' || (r ->> 'thread_id'),
        'msg_id', r ->> 'msg_id', 'from', r ->> 'from', 'reason', r ->> 'reason',
        'snippet', r ->> 'snippet');
    end if;
  end loop;

  if not card_on then pushes := '[]'::jsonb; end if;

  update norns_mail_watch
     set after_ts = coalesce((p ->> 'after')::bigint, after_ts),
         last_error = coalesce(err, case when nullif(p ->> 'calendar_error', '') is not null
                                         then 'Calendar check: ' || left(p ->> 'calendar_error', 250) end),
         last_ok = case when err is null then now() else last_ok end,
         last_counts = jsonb_build_object('at', now(), 'scanned', p -> 'scanned', 'blocked', p -> 'blocked',
                         'raised', jsonb_array_length(pushes), 'applied', n_applied, 'failed', n_failed,
                         'events', n_events, 'gone', n_gone, 'calendar', cal, 'ms', p -> 'ms')
   where id = 1;

  return jsonb_build_object('pushes', pushes,
    'badge', case when card_on then (select count(*) from norns_alerts_todos
               where list = 'requires_action' and cleared_at is null and done_at is null) else 0 end,
    -- threads in this batch with an open Requires Action row: live filing keeps them there
    'open_threads', coalesce((select jsonb_agg(distinct t.gmail_thread_id) from norns_alerts_todos t
                    where t.list = 'requires_action' and t.cleared_at is null and t.done_at is null
                      and t.gmail_thread_id in (select jsonb_array_elements(coalesce(p -> 'messages', '[]'::jsonb)) ->> 'thread_id')),
                    '[]'::jsonb));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_record(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare x jsonb; w norns_mail_watch; n int := 0; learned int := 0; snd text;
begin
  select * into w from norns_mail_watch where id = 1;
  for x in select jsonb_array_elements(coalesce(p -> 'usage', '[]'::jsonb)) loop
    insert into norns_run_api_usage (model, input_tokens, output_tokens, cost_usd, msg_id, purpose)
    values (x ->> 'model', (x ->> 'input_tokens')::int, (x ->> 'output_tokens')::int, (x ->> 'cost_usd')::numeric, x ->> 'msg_id',
            case when x ->> 'purpose' in ('sort', 'ask', 'extract', 'note') then x ->> 'purpose' else 'sort' end);
  end loop;
  for x in select jsonb_array_elements(coalesce(p -> 'results', '[]'::jsonb)) loop
    -- Junk, Spam and Trash are always quiet: none of it pushes or becomes a highlight.
    if x ->> 'label' in ('Junk', 'Spam', 'Trash') then x := x || '{"push": "quiet", "highlight": ""}'::jsonb; end if;
    insert into norns_alerts_mail_decisions (msg_id, thread_id, sender, sender_name, subject, rule_id, label, push, highlight, decided_by, mode, topic)
    values (x ->> 'msg_id', x ->> 'thread_id', lower(x ->> 'from'), x ->> 'name', left(x ->> 'subject', 300),
            nullif(x ->> 'rule_id', '')::bigint, x ->> 'label', x ->> 'push', left(nullif(x ->> 'highlight', ''), 140),
            x ->> 'by', w.mode,
            case when x ->> 'topic' in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries', 'Inbox') then x ->> 'topic' end)
    on conflict (msg_id) do nothing;
    n := n + 1;
    -- Live: mail the sorter calls Requires Action gets a row even when the script's rules missed it.
    if w.mode = 'live' and x ->> 'label' = 'Requires Action' then
      insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id, source)
      values ('requires_action', 'mail',
              left(coalesce(nullif(x ->> 'name', ''), x ->> 'from') || ': ' || coalesce(nullif(x ->> 'subject', ''), '(no subject)'), 300),
              left('Sorted as Requires Action' || coalesce(' · ' || nullif(x ->> 'highlight', ''), ''), 300),
              'watch:' || (x ->> 'msg_id'), x ->> 'thread_id', 'watch')
      on conflict (item_key) where item_key is not null do nothing;
    end if;
    snd := lower(x ->> 'from');
    if x ->> 'by' = 'haiku' and x ->> 'learn' in ('sender', 'domain')
       and x ->> 'label' in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') and nullif(x ->> 'rule_id', '') is null
       and position('@' in snd) > 0 then
      insert into norns_mail_rules (kind, pattern, label, push, judge, source, note)
      values (x ->> 'learn', case x ->> 'learn' when 'sender' then snd else split_part(snd, '@', 2) end,
              x ->> 'label', case when x ->> 'push' = 'push' then 'highlight' else x ->> 'push' end,
              coalesce((x ->> 'content_varies')::boolean, false)
                or x ->> 'learn' = 'domain'
                or x ->> 'label' <> 'Money',
              'learned', 'from ' || left(x ->> 'subject', 80))
      on conflict (kind, pattern) do nothing;
      if found then learned := learned + 1; end if;
    end if;
  end loop;
  -- A failed model call shows on the Alerts page as a Watch error until a run succeeds.
  if jsonb_array_length(coalesce(p -> 'errors', '[]'::jsonb)) > 0 then
    update norns_mail_watch set last_error = 'Mail sorting: ' || left(p -> 'errors' ->> 0, 250) where id = 1;
  end if;
  return jsonb_build_object('recorded', n, 'learned', learned);
end $function$
;

CREATE OR REPLACE FUNCTION public.engine_watch_unspam(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare r jsonb; s text; lbl text; n int := 0; dropped int := 0; k int;
begin
  for r in select jsonb_array_elements(coalesce(p -> 'threads', '[]'::jsonb)) loop
    s := lower(coalesce(r ->> 'from', ''));
    if position('@' in s) > 0 then
      delete from norns_mail_rules where kind = 'sender' and pattern = s and label = 'Spam';
      get diagnostics k = row_count;
      dropped := dropped + k;
    end if;
    update norns_alerts_mail_decisions set verdict = 'not_spam', verdict_at = now()
     where thread_id = r ->> 'thread_id' and verdict is distinct from 'not_spam';
    select coalesce(case when d.label in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') then d.label end,
                    case when d.topic in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') then d.topic end)
      into lbl
      from norns_alerts_mail_decisions d where d.thread_id = r ->> 'thread_id'
     order by d.created_at desc limit 1;
    if lbl is not null then
      insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
      values (r ->> 'thread_id', array[lbl], array['INBOX'], false);
    end if;
    n := n + 1;
  end loop;
  return jsonb_build_object('threads', n, 'rules_dropped', dropped);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.norns_is_member()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$ select exists (select 1 from norns_app_users where user_id = auth.uid()) $function$
;

CREATE OR REPLACE FUNCTION public.norns_require_user()
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if auth.uid() is null or not exists (select 1 from norns_app_users where user_id = auth.uid()) then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  return auth.uid();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.norns_row_owner()
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n int; v uuid;
begin
  if auth.uid() is not null then return auth.uid(); end if;
  select count(*), min(user_id::text)::uuid into n, v from norns_app_users;
  if n <> 1 then
    raise exception 'this project has % users, so the row must name its user_id', n using errcode = '23502';
  end if;
  return v;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_cards()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', id, 'kind', kind, 'status', status, 'page', page, 'sort', sort,
      'type', type, 'version', version, 'title', title, 'blurb', blurb,
      'source', source, 'template', template)
    order by page nulls last, sort, id) from norns_app_cards), '[]'::jsonb);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.norns_problems(today date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- What is broken or about to close, worked out live. Read by page_data()
  -- for the Alerts page and by duet_brief() for Duet's morning brief, so the
  -- two can never disagree.
  select coalesce((
      select jsonb_agg(jsonb_build_object('tag', x.tag, 'txt', x.txt, 'detail', x.detail))
      from (
        -- Mail reading (mail-extract) replaced the 10am sweep on 2026-11-19, so
        -- its health is what is watched: emails it gave up on, or a queue that
        -- has stopped moving.
        select 'Extract' as tag,
               case when e.failed > 0
                      then 'Mail reading gave up on ' || e.failed || ' email' || case when e.failed = 1 then '' else 's' end
                    else 'Mail reading is behind: ' || e.stuck || ' email' || case when e.stuck = 1 then '' else 's' end
                         || ' waiting over an hour' end as txt,
               left(e.last_error, 240) as detail
        from (select count(*) filter (where x.status in ('failed', 'expired')
                                        and x.created_at > now() - interval '2 days') as failed,
                     count(*) filter (where x.status = 'pending'
                                        and x.created_at < now() - interval '1 hour') as stuck,
                     max(x.error) filter (where x.status in ('failed', 'expired')
                                            and x.created_at > now() - interval '2 days') as last_error
              from norns_mail_extractions x) e
        where (e.failed > 0 or e.stuck > 0)
          and exists (select 1 from norns_mail_watch w where w.id = 1 and w.extract_mode = 'live')
        union all
        select 'Bank',
               case when b.started_at < now() - interval '30 hours'
                      then 'Bank feed has not run since '
                           || to_char(b.started_at at time zone 'America/Los_Angeles', 'Mon FMDD')
                    when coalesce((b.counts ->> 'rows_inserted')::int, 0)
                       + coalesce((b.counts ->> 'rows_skipped')::int, 0) = 0
                      then 'Bank feed loaded nothing'
                    else 'Bank feed reported errors' end,
               left(b.error, 240)
        from (select l.* from norns_run_logs l where l.job = 'bank_feed'
              order by l.started_at desc limit 1) b
        where b.started_at < now() - interval '30 hours'
           or coalesce((b.counts ->> 'rows_inserted')::int, 0)
            + coalesce((b.counts ->> 'rows_skipped')::int, 0) = 0
           or b.error is not null
        union all
        select 'Watch',
               case when w.last_ok is null and w.last_error is null then 'Mail watch is not installed yet'
                    when w.last_ok is null or w.last_ok < now() - interval '30 minutes'
                      then 'Mail watch has not checked mail since '
                           || coalesce(to_char(w.last_ok at time zone 'America/Los_Angeles', 'Mon FMDD FMHH12:MIam'), 'it started')
                    else 'Mail watch reported a problem' end,
               left(w.last_error, 240)
        from norns_mail_watch w
        where w.id = 1
          and (w.last_ok is null or w.last_ok < now() - interval '30 minutes' or w.last_error is not null)
        union all
        select 'Settlement',
               s.title || ' — claim closes ' || case when s.deadline = today then 'today'
                 when s.deadline = today + 1 then 'tomorrow'
                 else 'in ' || (s.deadline - today) || ' days' end,
               coalesce(s.payout || ' · ', '') || 'File it from the Settlements card.'
        from norns_alerts_settlements s
        where s.status = 'new' and s.deadline between today and today + 13
      ) x), '[]'::jsonb)
$function$
;

-- "Institution Account": AmEx Gold credit, Wealthfront Checking. The stored name is untouched.
CREATE OR REPLACE FUNCTION public.norns_account_label(p_bank text, p_name text, p_kind text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $f$
  select btrim(
    case when coalesce(p_bank, '') = '' or position(lower(p_bank) in lower(p_name)) > 0 then '' else p_bank || ' ' end
    || case when p_kind = 'checking' and p_name ~* 'cash$' then regexp_replace(p_name, 'cash$', 'Checking', 'i') else p_name end
    || case when p_kind = 'credit' and p_name !~* 'credit' then ' credit' else '' end)
$f$;

CREATE OR REPLACE FUNCTION public.page_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  today date := (now() at time zone 'America/Los_Angeles')::date;
begin
  perform norns_require_user();

  return jsonb_build_object(
    'transactions', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'date', t.date, 'desc', t.description,
               'cat', t.category, 'amt', t.amount, 'acct', t.account_id, 'wed', exists (select 1 from norns_balance_tracker_links k join norns_balance_trackers r on r.id = k.tracker_id where k.txn_id = t.id and r.name = 'Wedding'))
             order by t.date desc, t.id desc)
      from norns_balance_transactions t where t.user_id = auth.uid()), '[]'::jsonb),

    -- a failed run writes a row too, with nothing seen; that is not a sync
    'synced', (
      select to_char(max(started_at) at time zone 'America/Los_Angeles', 'Mon FMDD')
             || ' at ' || to_char(max(started_at) at time zone 'America/Los_Angeles', 'FMHH12:MI AM')
      from norns_run_logs
      where job = 'bank_feed'
        and coalesce((counts ->> 'rows_inserted')::int, 0)
          + coalesce((counts ->> 'rows_skipped')::int, 0) > 0),

    'accounts', coalesce((select jsonb_object_agg(a.id::text, norns_account_label(a.bank, a.name, a.kind))
                            from norns_balance_accounts a where a.user_id = auth.uid()), '{}'::jsonb),

    -- the kind of each account (credit, checking, savings, ...), so a card can offer only real accounts
    'account_kinds', coalesce((select jsonb_object_agg(a.id::text, a.kind)
                                 from norns_balance_accounts a where a.user_id = auth.uid()), '{}'::jsonb),

    -- merchants he has confirmed ('yes') or dismissed ('no') as subscriptions
    'sub_flags', coalesce((select jsonb_object_agg(c.clean_name, c.subscription)
                             from norns_balance_merchant_categories c
                            where c.user_id = auth.uid() and c.subscription is not null), '{}'::jsonb),

    'jobs', jsonb_build_object(
      'counts', coalesce((select jsonb_object_agg(kind, n)
                          from (select kind, count(*)::int n from norns_alerts_job_events group by kind) k), '{}'::jsonb)),

    -- To Do and Requires Action share norns_alerts_todos. A crossed-off row stays
    -- on the page until the next email sweep clears it.
    'todos', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'text', t.text, 'done', t.done_at is not null,
               -- the note under the line, without the tracking tags Claude files by
               'detail', nullif(array_to_string(array(
                 select s from unnest(string_to_array(t.detail, ' | ')) s
                  where s !~ '^\s*(Project|side|session|last):'), ' | '), ''))
             order by t.created_at, t.id)
      from norns_alerts_todos t
      where t.user_id = auth.uid() and t.list = 'todo' and t.cleared_at is null), '[]'::jsonb),

    -- Backlog: tasks he has parked. The page folds them away under To Do and
    -- leaves them out of every count and the badge.
    'backlog', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'text', t.text, 'done', t.done_at is not null,
               -- the note under the line, without the tracking tags Claude files by
               'detail', nullif(array_to_string(array(
                 select s from unnest(string_to_array(t.detail, ' | ')) s
                  where s !~ '^\s*(Project|side|session|last):'), ' | '), ''))
             order by t.created_at, t.id)
      from norns_alerts_todos t
      where t.user_id = auth.uid() and t.list = 'backlog' and t.cleared_at is null), '[]'::jsonb),

    'actions', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'text', t.text,
               'detail', t.detail, 'done', t.done_at is not null, 'file_to', t.file_to, 'verdict', t.verdict, 'note', t.note,
               'due', t.due_at, 'watch', t.source = 'watch')
             -- anything with a deadline first, soonest on top
             order by t.due_at nulls last, t.created_at, t.id)
      from norns_alerts_todos t
      where t.user_id = auth.uid() and t.list = 'requires_action' and t.cleared_at is null), '[]'::jsonb),

    -- the key a phone subscribes to push with; null until the watch first runs
    'push_key', (select w.vapid_public from norns_mail_watch w where w.id = 1),

    -- every statement credit Amex has posted this calendar year; the page
    -- works out which cycle and which credit row each belongs to
    'credit_postings', coalesce((
      select jsonb_agg(jsonb_build_object('card', a.name, 'd', t.date, 'amt', t.amount, 'desc', t.description)
             order by t.date)
      from norns_balance_transactions t
      join norns_balance_accounts a on a.id = t.account_id
      where a.user_id = auth.uid() and a.bank = 'AmEx' and a.kind = 'credit'
        and t.amount > 0 and t.description ilike '%credit%'
        and t.date >= date_trunc('year', today)::date), '[]'::jsonb),

    'credits', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'card', c.card, 'name', c.name,
               'amt', c.amount, 'amt_dec', c.amount_december, 'period', c.period,
               'match', c.match, 'claimed', c.claimed, 'claimed_cycle', c.claimed_cycle,
               'claimed_as_of', c.claimed_as_of, 'icon', c.icon_domain, 'remind', c.remind, 'expected_day', c.expected_day)
             order by c.sort_order)
      from norns_balance_credits c where c.user_id = auth.uid()), '[]'::jsonb),

    -- Settlements that are still his to act on: a question about whether he owns
    -- the product, found, or filed and not yet paid. Done and skipped rows are
    -- kept only so the sweep never raises them again. Soonest deadline first.
    'settlements', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'title', s.title, 'url', s.claim_url,
               'deadline', s.deadline, 'payout', s.payout, 'proof', s.proof_required,
               'evidence', s.evidence, 'claim_id', s.claim_id, 'status', s.status,
               'asks_about', s.asks_about, 'notes', s.notes)
             order by s.deadline nulls last, s.id)
      from norns_alerts_settlements s
      where s.status in ('ask', 'new', 'ongoing')
        and (s.deadline is null or s.deadline >= today or s.status = 'ongoing')), '[]'::jsonb),

    'settlement_statuses', to_jsonb(enum_range(null::accountant_settlement_status)),

    -- the numbers set from the page itself, e.g. the heatmap's day budget
    'settings', coalesce((select jsonb_object_agg(e.key, e.value) from norns_app_settings e where e.user_id = auth.uid()), '{}'::jsonb),

    -- the quiet line on Alerts: database size now, and Cloudflare builds as
    -- of the newest bank sweep that counted them (free plan: 500 MB, 500 builds)
    'usage', jsonb_build_object(
      'db_bytes', pg_database_size(current_database()),
      'db_limit', 500 * 1024 * 1024,
      'cloudflare', (select l.summary -> 'cloudflare' from norns_run_logs l
                     where l.job = 'bank_feed' and l.summary ? 'cloudflare'
                     order by l.started_at desc limit 1)),

    -- Problems are worked out on every load rather than stored. Each clears
    -- itself the moment its cause is gone, so none of them can be crossed off.
    'problems', norns_problems(today)
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_highlight_dismiss(p_sender text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  update norns_alerts_mail_decisions set dismissed_at = now()
   where sender = lower(p_sender) and dismissed_at is null and highlight is not null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_highlights()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return coalesce((
    select jsonb_agg(jsonb_build_object('sender', h.sender, 'name', h.name, 'note', h.note,
             'thread', h.thread_id, 'n', h.n, 'at', h.at) order by h.at desc)
    from (
      select distinct on (d.sender) d.sender, d.sender_name name, d.highlight note, d.thread_id, d.created_at at,
             count(*) over (partition by d.sender) n
        from norns_alerts_mail_decisions d
       where d.highlight is not null and d.dismissed_at is null and d.label not in ('Junk', 'Spam', 'Trash')
         and d.created_at >= now() - interval '7 days'
         -- handled: its Requires Action row was crossed off and filed after it arrived
         and not exists (select 1 from norns_alerts_todos t
                          where t.list = 'requires_action' and t.gmail_thread_id = d.thread_id
                            and t.cleared_at is not null and t.cleared_at >= d.created_at)
       order by d.sender, d.created_at desc) h), '[]'::jsonb);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_layout_get()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  -- the caller's own layout, or null when they have never edited it
  return (select layout from norns_app_layouts where user_id = auth.uid());
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_layout_set(p_layout jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  -- null puts the caller back on the default layout
  if p_layout is null or p_layout = 'null'::jsonb then
    delete from norns_app_layouts where user_id = auth.uid();
    return;
  end if;
  if jsonb_typeof(p_layout) <> 'object' or jsonb_typeof(p_layout -> 'pages') <> 'array' then
    raise exception 'a layout is an object with a pages array' using errcode = '22023';
  end if;
  if octet_length(p_layout::text) > 65536 then
    raise exception 'layout over 64 KB' using errcode = '22023';
  end if;
  insert into norns_app_layouts (user_id, layout) values (auth.uid(), p_layout)
  on conflict (user_id) do update set layout = excluded.layout, updated_at = now();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_monarch_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return jsonb_build_object(
    'accounts', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'label', norns_account_label(a.bank, a.name, a.kind),
        'kind', a.kind, 'owner', a.owner, 'bank', a.bank, 'last4', a.last4,
        'balance', a.balance, 'as_of', a.balance_as_of) order by a.kind, a.bank, a.name)
      from norns_balance_accounts a where a.user_id = auth.uid() and a.active), '[]'::jsonb),
    'balances', coalesce((select jsonb_agg(jsonb_build_object('acct', b.account_id, 'd', b.as_of,
        'bal', b.balance) order by b.as_of, b.account_id)
      from norns_wallet_balance_history b where b.account_id in (select x.id from norns_balance_accounts x where x.user_id = auth.uid()) and b.as_of >= current_date - 400), '[]'::jsonb));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_push_subscribe(p_endpoint text, p_p256dh text, p_auth text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  if p_endpoint !~ '^https://' or coalesce(p_p256dh, '') = '' or coalesce(p_auth, '') = '' then
    raise exception 'bad subscription';
  end if;
  insert into norns_app_push_subs (endpoint, p256dh, auth, user_id)
  values (p_endpoint, p_p256dh, p_auth, auth.uid())
  on conflict (endpoint) do update
    set p256dh = excluded.p256dh, auth = excluded.auth, user_id = excluded.user_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_rename(p_txn_id bigint, p_name text, p_category text, p_whole_merchant boolean)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_from text;
  v_raw text;
  v_pattern text;
  v_count int;
begin
  perform norns_require_user();
  if v_name = '' or length(v_name) > 80 then
    raise exception 'a name is 1 to 80 characters' using errcode = '22023';
  end if;

  select description, raw_description into v_from, v_raw
    from norns_balance_transactions where id = p_txn_id and user_id = auth.uid();
  if not found then
    raise exception 'no transaction %', p_txn_id using errcode = 'P0002';
  end if;

  -- a missing flag means this charge only, never the whole merchant
  if not coalesce(p_whole_merchant, false) then
    update norns_balance_transactions set description = v_name, category = p_category where id = p_txn_id and user_id = auth.uid();
    return 1;
  end if;

  -- The alias is matched against the bank's own text, so build the pattern
  -- from that when the row has it. Falling back to the shown name only works
  -- where the bank's text held no digits, * or #.
  v_pattern := coalesce(accountant_alias_pattern(v_raw),
                        btrim(regexp_replace(v_from, '[0-9#*]', '', 'g')));
  if v_pattern <> '' then
    insert into norns_balance_merchant_aliases (user_id, raw_pattern, clean_name) values (auth.uid(), v_pattern, v_name)
    on conflict (user_id, raw_pattern) do update set clean_name = excluded.clean_name;
  end if;
  if p_category is not null then
    insert into norns_balance_merchant_categories (user_id, clean_name, category) values (auth.uid(), v_name, p_category)
    on conflict (user_id, clean_name) do update set category = excluded.category;
  end if;

  update norns_balance_transactions set description = v_name, category = p_category where description = v_from and user_id = auth.uid();
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_setting_set(p_key text, p_value jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  hi numeric := case when p_key = 'canada_target_cad' then 99999999 else 99999 end;
begin
  perform norns_require_user();
  -- a null value clears the setting, so the page falls back to its default
  if p_value is null or p_value = 'null'::jsonb then
    delete from norns_app_settings where key = p_key and user_id = auth.uid();
    return;
  end if;
  -- heat_day, heat_top and canada_target_cad: one dollar figure each
  if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}')::numeric not between 1 and hi then
    raise exception '% must be a number from 1 to %', p_key, hi using errcode = '22023';
  end if;
  -- the key itself is checked by the table's constraint
  insert into norns_app_settings (user_id, key, value) values (auth.uid(), p_key, p_value)
  on conflict (user_id, key) do update set value = excluded.value, updated_at = now();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_settlement_set(p_id bigint, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_was accountant_settlement_status;
  v_what text;
begin
  perform norns_require_user();
  select status, asks_about into v_was, v_what from norns_alerts_settlements where id = p_id;
  if not found then
    raise exception 'no settlement %', p_id using errcode = 'P0002';
  end if;
  update norns_alerts_settlements
     set status = p_status::accountant_settlement_status, status_at = now()
   where id = p_id;
  -- "I have it" on a question: he owns the thing, so it joins the asset list
  -- and the next sweep matches on it without asking again.
  if v_was = 'ask' and p_status = 'new' and coalesce(btrim(v_what), '') <> '' then
    insert into norns_alerts_settlement_assets (name, kind, owned, notes)
    values (btrim(v_what), 'other', true, 'confirmed on the Settlements card')
    on conflict (kind, name) do update set owned = true, updated_at = now();
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_todo_add(p_text text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_text text := btrim(coalesce(p_text, ''));
  new_id bigint;
begin
  perform norns_require_user();
  if v_text = '' or length(v_text) > 200 then
    raise exception 'a to-do is 1 to 200 characters' using errcode = '22023';
  end if;
  insert into norns_alerts_todos (user_id, list, text) values (auth.uid(), 'todo', v_text) returning id into new_id;
  return new_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_todo_feedback(p_id bigint, p_verdict text, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare t norns_alerts_todos; s text; v text := nullif(p_verdict, ''); n text := left(nullif(btrim(coalesce(p_note, '')), ''), 500);
begin
  perform norns_require_user();
  if v is not null and v not in ('spam', 'quiet', 'important') then
    raise exception 'unknown verdict' using errcode = '22023';
  end if;
  -- The watch files a crossed-off row within about 5 minutes; a verdict or a
  -- note still lands for a day after that.
  select * into t from norns_alerts_todos
   where id = p_id and user_id = auth.uid() and list = 'requires_action'
     and (cleared_at is null or cleared_at > now() - interval '24 hours');
  if t.id is null then return; end if;
  update norns_alerts_todos
     set verdict = v, note = n,
         file_to = case when t.cleared_at is not null then t.file_to
                        when t.kind in ('mail', 'draft') and v = 'spam' then 'Spam'
                        when t.kind in ('mail', 'draft') and v in ('quiet', 'important') and t.file_to in ('Spam', 'Trash') then 'Save'
                        else t.file_to end,
         -- a new or changed note waits for the notes worker again
         note_processed_at = case when n is distinct from t.note then null else t.note_processed_at end,
         note_claimed_at   = case when n is distinct from t.note then null else t.note_claimed_at end,
         note_result       = case when n is distinct from t.note then null else t.note_result end
   where id = p_id;
  -- filed already and now called spam: move the thread to Spam too
  if t.cleared_at is not null and v = 'spam' and t.verdict is distinct from 'spam'
     and t.kind in ('mail', 'draft') and t.gmail_thread_id is not null then
    insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash, spam)
    values (t.gmail_thread_id, '{}', '{}', false, true);
  end if;
  -- teach the sender rule the mail watch reads, so the next one is handled without him
  select d.sender into s from norns_alerts_mail_decisions d
   where d.msg_id = split_part(coalesce(t.item_key, ''), ':', 2) limit 1;
  if s is not null and v = 'spam' then
    -- his answer on this email, then the whole sender unless it also sends mail he keeps
    update norns_alerts_mail_decisions set verdict = 'spam', verdict_at = now()
     where msg_id = split_part(coalesce(t.item_key, ''), ':', 2);
    perform engine_spam_learn(s);
  elsif s is not null and v is not null then
    insert into norns_mail_rules (kind, pattern, label, push, judge, source, note)
    values ('sender', lower(s),
            case v when 'quiet' then 'Save' else 'Requires Action' end,
            case v when 'important' then 'push' else 'quiet' end,
            true, 'taught', left(coalesce(n, 'marked ' || v || ' on the Alerts page'), 300))
    on conflict (kind, pattern) do update
      set label = excluded.label, push = excluded.push, judge = excluded.judge,
          source = 'taught', note = excluded.note;
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_todo_set(p_id bigint, p_done boolean, p_file_to text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  -- the page may only pick where a reply-needed email goes: Save or Spam
  update norns_alerts_todos
     set done_at = case when p_done then coalesce(done_at, now()) end,
         file_to = case when kind in ('mail', 'draft') and p_file_to in ('Save', 'Spam', 'Trash')
                        then case when p_file_to = 'Trash' then 'Spam' else p_file_to end else file_to end
   where id = p_id and user_id = auth.uid() and cleared_at is null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_wallet_data()
 RETURNS json
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return json_build_object(
    'accounts', (select coalesce(json_agg(json_build_object(
             'id', a.id, 'name', a.name, 'bank', a.bank, 'kind', a.kind,
             'owner', a.owner, 'last4', a.last4,
             'balance', a.balance, 'as_of', a.balance_as_of)
           order by a.kind, a.bank, a.name), '[]'::json)
      from norns_balance_accounts a
      where a.user_id = auth.uid() and a.active and a.balance is not null),
    'canada_target', (select (value #>> '{}')::numeric from norns_app_settings
                      where user_id = auth.uid() and key = 'canada_target_cad'));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_wedding(p_txn_id bigint, p_wedding boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare wtag smallint := (select id from norns_balance_trackers where name = 'Wedding');
begin
  perform norns_require_user();
  if not exists (select 1 from norns_balance_transactions where id = p_txn_id and user_id = auth.uid()) then
    raise exception 'no transaction %', p_txn_id using errcode = 'P0002';
  end if;
  -- one charge only: a merchant is never wholly wedding. A charge with no group shows under Other wedding costs
  if coalesce(p_wedding, false) then
    insert into norns_balance_tracker_links (txn_id, tracker_id) values (p_txn_id, wtag) on conflict do nothing;
  else
    delete from norns_balance_tracker_links where txn_id = p_txn_id and tracker_id = wtag;
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.preview_monarch_balances_page()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return jsonb_build_object(
    'accounts', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name,
        'kind', a.kind, 'owner', a.owner, 'bank', a.bank, 'active', a.active) order by a.id)
      from norns_balance_accounts a where a.user_id = auth.uid()), '[]'::jsonb),
    'balances', coalesce((select jsonb_agg(jsonb_build_object('acct', b.account_id, 'd', b.as_of,
        'bal', b.balance, 'avail', b.available) order by b.as_of, b.account_id)
      from preview_monarch_balances b where b.as_of >= current_date - 400), '[]'::jsonb));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.sweep_finish(p_run_id bigint, p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
-- Everything the email sweep writes, in one call. Every row is written on its
-- own, so one bad row is named in failures instead of losing the rest.
--   p.mail_log   [{gmail_thread_id, action, label, subject_snippet, note}]
--   p.todos      [{kind, text, detail, item_key, gmail_thread_id, gmail_draft_id, calendar_event_id, file_to}]
--   p.cleared    [norns_alerts_todos.id]  rows Step 2 filed
--   p.job_events [{gmail_thread_id, kind, company, role, occurred_at, note}]
--   p.suspects   [{thread, msg_id, sender, sender_name, subject, topic}]  mail it thinks
--                is junk: left in the inbox, answered in the Mail Check card
--   p.orders     [{merchant, name, total, ordered_on, items, order_ref, gmail_thread_id}]
--                then accountant_match_orders() names the charges they match
--   p.actions    [{thread, add: [label], remove: [label], spam}]  Gmail work the
--                watch script does within 10 minutes: labels, archive, Spam (never trash)
--   p.counts     {scanned, labeled, trashed, drafts, events, settlement_notices, ...}
--   p.failures   [text]
--   p.error      text, set only when the run failed
declare
  today     date := (now() at time zone 'America/Los_Angeles')::date;
  failures  jsonb := coalesce(p -> 'failures', '[]'::jsonb);
  n_log     int := 0;
  n_raised  int := 0;
  n_cleared int := 0;
  n_jobs    int := 0;
  n_orders  int := 0;
  n_queued  int := 0;
  n_suspects int := 0;
  n         int;
  orders    jsonb;
  blocked   jsonb := '[]'::jsonb;
  retention jsonb;
  r         jsonb;
  sender    text;
  dates     date[];
begin
  for r in select jsonb_array_elements(coalesce(p -> 'mail_log', '[]'::jsonb)) loop
    begin
      insert into norns_mail_log (run_id, gmail_thread_id, action, label, subject_snippet, note)
      values (p_run_id, r ->> 'gmail_thread_id', r ->> 'action', r ->> 'label',
              r ->> 'subject_snippet', r ->> 'note');
      n_log := n_log + 1;
    exception when others then
      failures := failures || to_jsonb('Mail log row for thread ' || coalesce(r ->> 'gmail_thread_id', '?')
                                       || ' not written: ' || sqlerrm);
    end;
  end loop;

  for r in select jsonb_array_elements(coalesce(p -> 'todos', '[]'::jsonb)) loop
    begin
      -- a row the watch script raised for the same thread becomes this one
      update norns_alerts_todos
         set kind = r ->> 'kind', text = r ->> 'text', detail = r ->> 'detail',
             item_key = r ->> 'item_key', gmail_draft_id = r ->> 'gmail_draft_id',
             calendar_event_id = r ->> 'calendar_event_id', file_to = r ->> 'file_to',
             due_at = (r ->> 'due_at')::timestamptz, source = 'sweep'
       where id = (select w.id from norns_alerts_todos w
                    where w.source = 'watch' and w.list = 'requires_action'
                      and w.cleared_at is null and w.done_at is null
                      and w.gmail_thread_id = r ->> 'gmail_thread_id'
                    order by w.id limit 1);
      get diagnostics n = row_count;
      if n = 0 then
        insert into norns_alerts_todos (list, kind, text, detail, item_key, gmail_thread_id,
                                     gmail_draft_id, calendar_event_id, file_to, due_at, source)
        values ('requires_action', r ->> 'kind', r ->> 'text', r ->> 'detail', r ->> 'item_key',
                r ->> 'gmail_thread_id', r ->> 'gmail_draft_id', r ->> 'calendar_event_id',
                r ->> 'file_to', (r ->> 'due_at')::timestamptz, 'sweep')
        on conflict (item_key) where item_key is not null do nothing;
        get diagnostics n = row_count;
      end if;
      n_raised := n_raised + n;
    exception when others then
      failures := failures || to_jsonb('Requires Action item "' || coalesce(r ->> 'text', '?')
                                       || '" not written: ' || sqlerrm);
    end;
  end loop;

  begin
    update norns_alerts_todos set cleared_at = now()
     where cleared_at is null
       and id in (select jsonb_array_elements_text(coalesce(p -> 'cleared', '[]'::jsonb))::bigint);
    get diagnostics n_cleared = row_count;
  exception when others then
    failures := failures || to_jsonb('Cleared rows not marked: ' || sqlerrm);
  end;

  for r in select jsonb_array_elements(coalesce(p -> 'job_events', '[]'::jsonb)) loop
    begin
      insert into norns_alerts_job_events (gmail_thread_id, kind, company, role, occurred_at, note)
      values (r ->> 'gmail_thread_id', r ->> 'kind', r ->> 'company', r ->> 'role',
              (r ->> 'occurred_at')::timestamptz, r ->> 'note')
      on conflict (gmail_thread_id, kind, (coalesce(role, ''))) do nothing;
      get diagnostics n = row_count;
      n_jobs := n_jobs + n;
    exception when others then
      failures := failures || to_jsonb('Job event for ' || coalesce(r ->> 'company', '?')
                                       || ' not written: ' || sqlerrm);
    end;
  end loop;

  -- mail it thinks is junk stays in the inbox and waits on Mail Check; nothing is trashed or blocked
  for r in select jsonb_array_elements(coalesce(p -> 'suspects', '[]'::jsonb)) loop
    begin
      insert into norns_alerts_mail_decisions (msg_id, thread_id, sender, sender_name, subject, label, push, decided_by, mode, topic)
      values (coalesce(nullif(r ->> 'msg_id', ''), 'sweep:' || (r ->> 'thread')), r ->> 'thread', lower(r ->> 'sender'),
              r ->> 'sender_name', left(r ->> 'subject', 300), 'Junk', 'quiet', 'sweep', 'live',
              case when r ->> 'topic' in ('Jobs', 'Money', 'Coupons', 'People', 'Save', 'Deliveries') then r ->> 'topic' else 'Inbox' end)
      on conflict (msg_id) do update set label = 'Junk', push = 'quiet', highlight = null,
                                         verdict = null, verdict_at = null, topic = excluded.topic;
      n_suspects := n_suspects + 1;
    exception when others then
      failures := failures || to_jsonb('Junk check for thread ' || coalesce(r ->> 'thread', '?')
                                       || ' not queued: ' || sqlerrm);
    end;
  end loop;

  -- 2026-11-12: shipping and delivery notices, one row per shipment
  for r in select jsonb_array_elements(coalesce(p -> 'deliveries', '[]'::jsonb)) loop
    begin
      perform accountant_delivery_upsert(r, r ->> 'gmail_thread_id');
    exception when others then
      failures := failures || to_jsonb('Delivery from ' || coalesce(r ->> 'merchant', '?')
                                       || ' not recorded: ' || sqlerrm);
    end;
  end loop;

  for r in select jsonb_array_elements(coalesce(p -> 'orders', '[]'::jsonb)) loop
    begin
      insert into norns_money_orders (merchant, name, total, ordered_on, items, order_ref, gmail_thread_id)
      values (r ->> 'merchant', r ->> 'name', (r ->> 'total')::numeric, (r ->> 'ordered_on')::date,
              coalesce(r -> 'items', '[]'::jsonb), r ->> 'order_ref', r ->> 'gmail_thread_id')
      on conflict (lower(merchant), coalesce(order_ref, gmail_thread_id, ''), total) do nothing;
      get diagnostics n = row_count;
      n_orders := n_orders + n;
    exception when others then
      failures := failures || to_jsonb('Order "' || coalesce(r ->> 'name', '?')
                                       || '" not recorded: ' || sqlerrm);
    end;
  end loop;

  for r in select jsonb_array_elements(coalesce(p -> 'actions', '[]'::jsonb)) loop
    begin
      insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash, spam)
      values (r ->> 'thread',
              array(select jsonb_array_elements_text(coalesce(r -> 'add', '[]'::jsonb))),
              array(select jsonb_array_elements_text(coalesce(r -> 'remove', '[]'::jsonb))),
              false, coalesce((r ->> 'spam')::boolean, false));
      n_queued := n_queued + 1;
    exception when others then
      failures := failures || to_jsonb('Gmail work for thread ' || coalesce(r ->> 'thread', '?')
                                       || ' not queued: ' || sqlerrm);
    end;
  end loop;

  -- every run, so an order recorded on an earlier night matches once its charge posts
  begin
    orders := accountant_match_orders();
  exception when others then
    orders := jsonb_build_object('error', sqlerrm);
    failures := failures || to_jsonb('Charges were not named from order emails: ' || sqlerrm);
  end;

  begin
    retention := engine_prune();
  exception when others then
    retention := jsonb_build_object('error', sqlerrm);
  end;

  update norns_run_logs
     set finished_at = now(),
         status = case when nullif(p ->> 'error', '') is null then 'ok' else 'failed' end,
         error = nullif(p ->> 'error', ''),
         counts = coalesce(p -> 'counts', '{}'::jsonb)
                  || jsonb_build_object('raised', n_raised, 'cleared', n_cleared,
                                        'job_events', n_jobs, 'logged', n_log, 'queued', n_queued,
                                        'orders', n_orders,
                                        'charges_named', coalesce(jsonb_array_length(orders -> 'matched'), 0)),
         summary = jsonb_build_object('suspects', n_suspects, 'retention', retention,
                                      'orders', orders, 'failures', failures)
   where id = p_run_id and job = 'email_sweep';

  return jsonb_build_object('run_id', p_run_id, 'logged', n_log, 'raised', n_raised,
                            'cleared', n_cleared, 'job_events', n_jobs, 'orders', n_orders,
                            'named', orders, 'suspects', n_suspects, 'failures', failures);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.sweep_start()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
-- Everything the email sweep needs before it touches Gmail, in one call:
-- opens the run row, clears his crossed-off to-dos, and returns the open
-- Requires Action rows, recent job events and settlement threads.
declare
  run_id   bigint;
  today    date := (now() at time zone 'America/Los_Angeles')::date;
  cleared  int;
  w        norns_mail_watch;
begin
  insert into norns_run_logs (job) values ('email_sweep') returning id into run_id;
  select * into w from norns_mail_watch where id = 1;

  update norns_alerts_todos set cleared_at = now()
   where list in ('todo', 'backlog') and done_at is not null and cleared_at is null;
  get diagnostics cleared = row_count;

  return jsonb_build_object(
    'run_id', run_id,
    'today', today,
    'weekday', extract(isodow from today)::int,
    'sunday', extract(isodow from today) = 7,
    'todos_cleared', cleared,
    'calendar_checks', w.calendar_checks,
    'extract_mode', w.extract_mode,
    'open_items', coalesce((
      select jsonb_agg(to_jsonb(t) - 'list' - 'cleared_at' order by t.id)
        from norns_alerts_todos t
       where t.list = 'requires_action' and t.cleared_at is null), '[]'::jsonb),
    'job_events', coalesce((
      select jsonb_agg(jsonb_build_object('thread', j.gmail_thread_id, 'kind', j.kind,
               'company', j.company, 'role', j.role, 'on', j.occurred_at::date)
             order by j.occurred_at desc)
        from norns_alerts_job_events j
       where j.occurred_at > now() - interval '120 days'), '[]'::jsonb),
    'settlements', coalesce((
      select jsonb_agg(jsonb_build_object('title', s.title, 'claim_url', s.claim_url,
               'thread', s.gmail_thread_id, 'status', s.status) order by s.id)
        from norns_alerts_settlements s), '[]'::jsonb)
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_bills()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name, 'amt', b.amount,
             'due', b.due_on, 'repeat', b.repeat) order by b.due_on, b.id)
    from norns_alerts_bills b
    where b.user_id = auth.uid() and b.paid_at is null), '[]'::jsonb);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_bill_add(p_name text, p_amount numeric, p_due date, p_repeat text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_id bigint;
begin
  perform norns_require_user();
  if p_due is null then raise exception 'a bill needs a due date' using errcode = '22023'; end if;
  insert into norns_alerts_bills (name, amount, due_on, repeat)
  values (btrim(coalesce(p_name, '')), p_amount, p_due, coalesce(p_repeat, 'once'))
  returning id into v_id;
  return v_id;
end;
$function$
;

-- Paid: a one-off bill is done; a monthly or yearly one moves to its next date.
CREATE OR REPLACE FUNCTION public.page_bill_paid(p_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  update norns_alerts_bills b
     set due_on  = case b.repeat when 'monthly' then (b.due_on + interval '1 month')::date
                                 when 'yearly'  then (b.due_on + interval '1 year')::date
                                 else b.due_on end,
         paid_at = case when b.repeat = 'once' then now() else null end
   where b.id = p_id and b.user_id = auth.uid();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.page_bill_remove(p_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  delete from norns_alerts_bills where id = p_id and user_id = auth.uid();
end;
$function$
;

-- Confirm ('yes'), dismiss ('no') or clear (null) a merchant as a subscription. The
-- flag lives on the merchant's row in the category map; a merchant with no row yet
-- gets one, filed under the category most of its charges already carry.
CREATE OR REPLACE FUNCTION public.page_subscription_set(p_name text, p_value text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  if p_value is not null and p_value not in ('yes', 'no') then
    raise exception 'subscription is yes, no or null' using errcode = '22023';
  end if;
  update norns_balance_merchant_categories set subscription = p_value
   where user_id = auth.uid() and clean_name = p_name;
  if found then return; end if;
  if p_value is null then return; end if;
  insert into norns_balance_merchant_categories (user_id, clean_name, category, subscription)
  select auth.uid(), p_name, t.category, p_value
    from norns_balance_transactions t
   where t.user_id = auth.uid() and t.description = p_name and t.category is not null
   group by t.category order by count(*) desc limit 1;
  if not found then
    raise exception 'no categorized charge named %', p_name using errcode = 'P0002';
  end if;
end;
$function$
;

-- Applications 7 to 30 days old with no later rejection or interview from the same
-- company: one Requires Action item each, keyed followup:<event id> so a cleared
-- one is never raised twice (cleared rows are kept 90 days). service_role only.
CREATE OR REPLACE FUNCTION public.engine_job_followups()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n int;
begin
  with ins as (
    insert into norns_alerts_todos (list, kind, text, detail, item_key, source, due_at)
    select 'requires_action', 'followup',
           'Follow up: ' || coalesce(nullif(e.role, ''), 'application') || ' at ' || coalesce(e.company, 'a company'),
           'Applied ' || to_char(e.occurred_at at time zone 'America/Los_Angeles', 'Mon FMDD') || '. No reply yet.',
           'followup:' || e.id, 'sweep', null
      from norns_alerts_job_events e
     where e.kind = 'application'
       and e.occurred_at between now() - interval '30 days' and now() - interval '7 days'
       and not exists (select 1 from norns_alerts_job_events x
                        where x.kind in ('rejection', 'interview')
                          and lower(coalesce(x.company, '')) = lower(coalesce(e.company, ''))
                          and x.occurred_at > e.occurred_at)
    on conflict (item_key) where item_key is not null do nothing
    returning 1)
  select count(*) into n from ins;
  return n;
end;
$function$
;

revoke execute on function public.page_bills() from public, anon;
revoke execute on function public.page_bill_add(text, numeric, date, text) from public, anon;
revoke execute on function public.page_bill_paid(bigint) from public, anon;
revoke execute on function public.page_bill_remove(bigint) from public, anon;
revoke execute on function public.page_subscription_set(text, text) from public, anon;
revoke execute on function public.engine_job_followups() from public, anon, authenticated;

-- Mail Check (2026-11-24): the last 7 days of sorted mail he has not approved. 'body' is the start of the
-- message when mail-extract read it (about half of it), else empty.
CREATE OR REPLACE FUNCTION public.page_mailcheck()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform norns_require_user();
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', d.msg_id, 'thread', d.thread_id, 'from', d.sender,
             'name', d.sender_name, 'subject', d.subject, 'label', d.label, 'at', d.created_at,
             'flag', false, 'should', null, 'note', null,
             'body', left(regexp_replace(coalesce(e.body, ''), '\s+', ' ', 'g'), 240))
             order by d.created_at desc)
      from (select * from norns_alerts_mail_decisions
             where label is not null and check_status is null
               and created_at >= now() - interval '7 days'
             order by created_at desc limit 100) d
      left join norns_mail_extractions e on e.msg_id = d.msg_id), '[]'::jsonb);
end;
$function$
;

-- Junk leaves for the Gmail label Junk as it is sorted. Requires Action is not a Gmail label.
create or replace function public.engine_junk_file() returns trigger
language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
begin
  if new.label = 'Junk' and new.mode = 'live' and new.thread_id is not null
     and not exists (select 1 from norns_alerts_todos t
                      where t.gmail_thread_id = new.thread_id and t.list = 'requires_action'
                        and t.done_at is null and t.cleared_at is null) then
    insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
    values (new.thread_id, array['Junk'], array['INBOX'], false);
  end if;
  return new;
end;
$function$
;
drop trigger if exists junk_file on public.norns_alerts_mail_decisions;
create trigger junk_file after insert on public.norns_alerts_mail_decisions
  for each row execute function public.engine_junk_file();

create or replace function public.engine_queue_labels() returns trigger
language plpgsql set search_path to 'public', 'pg_temp' as $function$
begin
  new.add_labels := array_remove(new.add_labels, 'Requires Action');
  return new;
end;
$function$
;
drop trigger if exists queue_labels on public.norns_mail_queue;
create trigger queue_labels before insert or update of add_labels on public.norns_mail_queue
  for each row execute function public.engine_queue_labels();

-- All correct: approves the ids on screen that are not flagged, and logs each for tuning.
CREATE OR REPLACE FUNCTION public.page_mailcheck_ok(p_ids text[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n int;
begin
  perform norns_require_user();
  with u as (
    update norns_alerts_mail_decisions set check_status = 'ok', checked_at = now(),
           verdict = case when label = 'Junk' then 'spam' else verdict end,
           verdict_at = case when label = 'Junk' then now() else verdict_at end
     where msg_id = any(coalesce(p_ids, '{}')) and check_status is null and label is not null
     returning *),
  l as (
    insert into norns_mail_check_log (msg_id, sender, sender_name, subject, body, applied_label, decided_by,
                                      rule_kind, rule_pattern, verdict, mail_at)
    select u.msg_id, u.sender, u.sender_name, u.subject,
           left(regexp_replace(coalesce(e.body, ''), '\s+', ' ', 'g'), 500),
           u.label, u.decided_by, r.kind, r.pattern, 'ok', u.created_at
      from u left join norns_mail_extractions e on e.msg_id = u.msg_id
               left join norns_mail_rules r on r.id = u.rule_id
    on conflict (msg_id) do update set verdict = 'ok', correct_label = null, note = null, saved_at = now()
    returning msg_id)
  select count(*) into n from l;
  return n;
end;
$function$
;

-- Wrong: the label it should have, and what is wrong; logged for tuning. A blank label and note clears the flag.
CREATE OR REPLACE FUNCTION public.page_mailcheck_flag(p_id text, p_label text DEFAULT NULL::text, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare l text := nullif(btrim(coalesce(p_label, '')), ''); n text := left(nullif(btrim(coalesce(p_note, '')), ''), 500);
begin
  perform norns_require_user();
  if l is null and n is null then
    update norns_alerts_mail_decisions set check_status = null, check_label = null, check_note = null, checked_at = null
     where msg_id = p_id and check_status = 'wrong';
    delete from norns_mail_check_log where msg_id = p_id and verdict = 'wrong';
    return;
  end if;
  if l is not null and l not in ('Requires Action','Jobs','Money','People','Save','Deliveries','Coupons','Family','Digest','Junk','Spam','Trash','Inbox') then
    raise exception 'unknown label' using errcode = '22023';
  end if;
  update norns_alerts_mail_decisions set check_status = 'wrong', check_label = l, check_note = n, checked_at = now()
   where msg_id = p_id and label is not null;
  -- what he said about a Junk row is an example for the sorter
  update norns_alerts_mail_decisions
     set verdict = case when l in ('Junk','Spam','Trash') then 'spam' else 'not_spam' end, verdict_at = now(),
         topic = case when l in ('Jobs','Money','People','Save','Deliveries','Coupons','Inbox','Family') then l else topic end
   where msg_id = p_id and label = 'Junk' and l is not null;
  perform engine_mailcheck_apply(p_id);
  insert into norns_mail_check_log (msg_id, sender, sender_name, subject, body, applied_label, decided_by,
                                    rule_kind, rule_pattern, verdict, correct_label, note, mail_at)
  select d.msg_id, d.sender, d.sender_name, d.subject,
         left(regexp_replace(coalesce(e.body, ''), '\s+', ' ', 'g'), 500),
         d.label, d.decided_by, r.kind, r.pattern, 'wrong', l, n, d.created_at
    from norns_alerts_mail_decisions d left join norns_mail_extractions e on e.msg_id = d.msg_id
         left join norns_mail_rules r on r.id = d.rule_id
   where d.msg_id = p_id and d.label is not null
  on conflict (msg_id) do update set verdict = 'wrong', correct_label = excluded.correct_label,
                                     note = excluded.note, saved_at = now();
end;
$function$
;

-- Queues the Gmail fix for a corrected message (the watch does it): label swap, Spam, or back to the inbox.
CREATE OR REPLACE FUNCTION public.engine_mailcheck_apply(p_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare d norns_alerts_mail_decisions; l text; t text; rem text[];
begin
  select * into d from norns_alerts_mail_decisions where msg_id = p_id and check_status = 'wrong';
  if not found then return; end if;
  l := d.check_label;
  if l is null or l = d.label then return; end if;
  rem := case when d.label in ('Jobs','Money','Save','Deliveries','Coupons','Family','Digest','Junk')
              then array[d.label] else '{}' end;
  if l not in ('Junk','Spam','Trash') then
    delete from norns_mail_rules where kind = 'sender' and pattern = d.sender and label = 'Spam';
  end if;
  if l = 'Spam' then
    insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash, spam)
    values (d.thread_id, '{}', rem, false, true);
    perform engine_spam_learn(d.sender);
  elsif l = 'Trash' then
    insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
    values (d.thread_id, '{}', rem, true);
  elsif l in ('Inbox','Requires Action') then
    insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
    values (d.thread_id, array['INBOX'], rem, false);
  else
    t := case l when 'People' then 'Save' else l end;
    if d.label in ('Trash','Spam') then
      insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
      values (d.thread_id, array[t,'INBOX'], array['INBOX'], false);
    else
      insert into norns_mail_queue (gmail_thread_id, add_labels, remove_labels, trash)
      values (d.thread_id, array[t], rem || array['INBOX'], false);
    end if;
  end if;
end;
$function$
;

-- The tuning report, for the connector only: how often each label was right, and each correction with its message.
CREATE OR REPLACE FUNCTION public.engine_mail_check_report()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select jsonb_build_object(
    'by_label', coalesce((select jsonb_agg(x order by x->>'applied_label') from (
        select jsonb_build_object('applied_label', applied_label, 'decided_by', decided_by,
               'ok', count(*) filter (where verdict = 'ok'), 'wrong', count(*) filter (where verdict = 'wrong')) x
          from norns_mail_check_log group by applied_label, decided_by) t), '[]'::jsonb),
    'corrections', coalesce((select jsonb_agg(jsonb_build_object('sender', sender, 'subject', subject, 'body', body,
        'was', applied_label, 'should_be', correct_label, 'decided_by', decided_by, 'rule', rule_kind || ':' || rule_pattern,
        'note', note, 'saved_at', saved_at) order by saved_at desc)
        from norns_mail_check_log where verdict = 'wrong'), '[]'::jsonb));
$function$
;

revoke execute on function public.page_mailcheck() from public, anon;
revoke execute on function public.page_mailcheck_ok(text[]) from public, anon;
revoke execute on function public.page_mailcheck_flag(text, text, text) from public, anon;
revoke execute on function public.engine_mailcheck_apply(text) from public, anon, authenticated;
revoke execute on function public.engine_mail_check_report() from public, anon, authenticated;
revoke execute on function public.engine_junk_file() from public, anon, authenticated;
revoke execute on function public.engine_queue_labels() from public, anon, authenticated;
