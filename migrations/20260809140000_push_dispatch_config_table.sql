-- Fix: GUC app.settings.* requires superuser ALTER DATABASE (blocked in Studio).
-- Store push dispatch config in a table instead.

create schema if not exists private;

create table if not exists private.push_dispatch_config (
  key text primary key,
  value text not null
);

revoke all on table private.push_dispatch_config from public, anon, authenticated;
grant select on table private.push_dispatch_config to service_role;
grant all on table private.push_dispatch_config to postgres;

-- Local defaults (override for production by upserting these keys).
insert into private.push_dispatch_config (key, value) values
  ('edge_function_base_url', 'http://host.docker.internal:54321/functions/v1'),
  ('push_webhook_secret', 'local-dev-push-secret')
on conflict (key) do nothing;

create or replace function public.invoke_send_push(payload jsonb)
returns void
language plpgsql
security definer
set search_path = public, private, extensions
as $$
declare
  edge_base text;
  push_secret text;
  request_id bigint;
begin
  select value into edge_base
  from private.push_dispatch_config
  where key = 'edge_function_base_url';

  select value into push_secret
  from private.push_dispatch_config
  where key = 'push_webhook_secret';

  edge_base := nullif(trim(edge_base), '');
  push_secret := nullif(trim(push_secret), '');

  if edge_base is null or push_secret is null then
    raise warning 'invoke_send_push skipped: private.push_dispatch_config missing edge_function_base_url or push_webhook_secret';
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
-- Triggers run as definer / postgres contexts; keep execute for postgres
grant execute on function public.invoke_send_push(jsonb) to postgres;
