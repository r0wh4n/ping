-- Native ringing, phase 2.
--
-- An app build with its own ringing screen says so when it saves its push
-- token. send-push gives those a data-only call message, which the app's code
-- turns into a ringing call with the phone's ringtone. Older builds keep the
-- plain "is calling" notification, because a data-only message would show
-- them nothing at all.
alter table public.device_tokens add column if not exists native_calls boolean not null default false;

-- The caller hung up (or gave up) before anyone answered: stop the ringing on
-- the callee's phone, and turn "is calling" into "Missed call" everywhere else.
create or replace function public.end_ring(p_callee uuid)
returns boolean
language plpgsql security definer
set search_path to 'vault', 'public'
as $$
declare
  me uuid := auth.uid();
  secret text;
  base text;
begin
  if me is null or p_callee is null or p_callee = me then return false; end if;
  if not exists (
    select 1 from public.friendships f
    where f.status = 'accepted'
      and ((f.requester = me and f.addressee = p_callee) or (f.requester = p_callee and f.addressee = me))
  ) then
    return false;
  end if;
  if public.block_between(p_callee) then return false; end if;
  -- One end per ring at most; the same ceiling as ring_call, its own bucket.
  if not public.rl_hit('ringend:' || me::text, 6, 60) then return false; end if;

  select decrypted_secret into secret from vault.decrypted_secrets where name = 'push_webhook_secret';
  if secret is null then return false; end if;
  select decrypted_secret into base from vault.decrypted_secrets where name = 'functions_base_url';
  base := coalesce(base, 'https://wsdslkxdoqwspjfozwvl.supabase.co/functions/v1');

  perform net.http_post(
    url := base || '/send-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    body := jsonb_build_object('call_end', jsonb_build_object('caller', me, 'callee', p_callee))
  );
  return true;
end $$;

alter function public.end_ring(uuid) owner to postgres;
revoke all on function public.end_ring(uuid) from public, anon;
grant execute on function public.end_ring(uuid) to authenticated;
