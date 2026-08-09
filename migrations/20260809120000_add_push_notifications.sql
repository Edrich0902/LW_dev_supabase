-- Push notifications: device tokens, pastoral first-send claim, and pg_net dispatch hooks.

create extension if not exists pg_net with schema extensions;

-- ---------------------------------------------------------------------------
-- user_device_tokens
-- ---------------------------------------------------------------------------
create table if not exists public.user_device_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  fcm_token text not null,
  platform text not null check (platform in ('ios', 'android')),
  created_at timestamptz not null default timezone('utc'::text, now()),
  updated_at timestamptz not null default timezone('utc'::text, now()),
  constraint user_device_tokens_fcm_token_unique unique (fcm_token)
);

create index if not exists user_device_tokens_user_id_idx
  on public.user_device_tokens (user_id);

create or replace trigger handle_user_device_tokens_updated_at
  before update on public.user_device_tokens
  for each row execute function extensions.moddatetime('updated_at');

alter table public.user_device_tokens enable row level security;

create policy "Users can select own device tokens"
  on public.user_device_tokens
  for select
  to authenticated
  using (auth.uid() = user_id);

create policy "Users can insert own device tokens"
  on public.user_device_tokens
  for insert
  to authenticated
  with check (auth.uid() = user_id);

create policy "Users can update own device tokens"
  on public.user_device_tokens
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete own device tokens"
  on public.user_device_tokens
  for delete
  to authenticated
  using (auth.uid() = user_id);

grant select, insert, update, delete on table public.user_device_tokens to authenticated;
grant all on table public.user_device_tokens to service_role;

-- ---------------------------------------------------------------------------
-- pastoral_posts: first-publish push claim
-- ---------------------------------------------------------------------------
alter table public.pastoral_posts
  add column if not exists push_dispatched_at timestamptz null;

comment on column public.pastoral_posts.push_dispatched_at is
  'Set when the first publish push is claimed; republish never re-sends while non-null.';

-- ---------------------------------------------------------------------------
-- invoke helper (pg_net → Edge Function send-push)
-- Config (database settings, see DEPLOYMENT_GUIDE.md):
--   app.settings.edge_function_base_url  e.g. https://<ref>.supabase.co/functions/v1
--   app.settings.push_webhook_secret     shared with Edge env PUSH_WEBHOOK_SECRET
-- ---------------------------------------------------------------------------
create or replace function public.invoke_send_push(payload jsonb)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  edge_base text;
  push_secret text;
  request_id bigint;
begin
  edge_base := nullif(trim(current_setting('app.settings.edge_function_base_url', true)), '');
  push_secret := nullif(trim(current_setting('app.settings.push_webhook_secret', true)), '');

  if edge_base is null or push_secret is null then
    raise warning 'invoke_send_push skipped: app.settings.edge_function_base_url or push_webhook_secret not configured';
    return;
  end if;

  select net.http_post(
    url := rtrim(edge_base, '/') || '/send-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-push-secret', push_secret
    ),
    body := payload,
    timeout_milliseconds := 10000
  ) into request_id;
end;
$$;

revoke all on function public.invoke_send_push(jsonb) from public;
grant execute on function public.invoke_send_push(jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

-- Announcement: pending → sent (parallel to create_user_announcements)
create or replace function public.trigger_push_announcement_sent()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.state = 'sent' and old.state = 'pending' then
    perform public.invoke_send_push(
      jsonb_build_object(
        'event', 'announcement_sent',
        'entity_id', new.id
      )
    );
  end if;
  return new;
end;
$$;

drop trigger if exists push_announcement_sent_trigger on public.announcements;
create trigger push_announcement_sent_trigger
  after update of state on public.announcements
  for each row
  when (new.state = 'sent' and old.state = 'pending')
  execute function public.trigger_push_announcement_sent();

-- Group post: insert
create or replace function public.trigger_push_group_post_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.invoke_send_push(
    jsonb_build_object(
      'event', 'group_post_created',
      'entity_id', new.id
    )
  );
  return new;
end;
$$;

drop trigger if exists push_group_post_created_trigger on public.group_posts;
create trigger push_group_post_created_trigger
  after insert on public.group_posts
  for each row
  execute function public.trigger_push_group_post_created();

-- Pastoral blog: first publish only (claim push_dispatched_at)
create or replace function public.trigger_push_pastoral_blog_published()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed_id uuid;
begin
  -- INSERT already published, or UPDATE draft → published, claim once
  if tg_op = 'INSERT' then
    if new.is_published is true and new.push_dispatched_at is null then
      update public.pastoral_posts
      set push_dispatched_at = timezone('utc'::text, now())
      where id = new.id
        and push_dispatched_at is null
      returning id into claimed_id;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.is_published is true
      and (old.is_published is distinct from true)
      and new.push_dispatched_at is null
    then
      update public.pastoral_posts
      set push_dispatched_at = timezone('utc'::text, now())
      where id = new.id
        and push_dispatched_at is null
      returning id into claimed_id;
    end if;
  end if;

  if claimed_id is not null then
    perform public.invoke_send_push(
      jsonb_build_object(
        'event', 'pastoral_blog_published',
        'entity_id', claimed_id
      )
    );
  end if;

  return new;
end;
$$;

drop trigger if exists push_pastoral_blog_published_trigger on public.pastoral_posts;
create trigger push_pastoral_blog_published_trigger
  after insert or update of is_published on public.pastoral_posts
  for each row
  execute function public.trigger_push_pastoral_blog_published();

grant execute on function public.trigger_push_announcement_sent() to authenticated;
grant execute on function public.trigger_push_announcement_sent() to service_role;
grant execute on function public.trigger_push_group_post_created() to authenticated;
grant execute on function public.trigger_push_group_post_created() to service_role;
grant execute on function public.trigger_push_pastoral_blog_published() to authenticated;
grant execute on function public.trigger_push_pastoral_blog_published() to service_role;
