-- Ring someone's phone when you call them.
--
-- A call's offer travels over a realtime channel that only an open app hears,
-- so a friend whose app was closed never knew they were being called. The
-- caller now also asks for a push ("@you is calling"); opening Ping from it
-- tells the caller to resend the offer (useCall's "ready").
--
-- Fan-out lives in send-push, like the message and agent-room pushes: this
-- function only decides whether the ring is allowed and hands over ids the
-- edge function can trust, since only the database holds the webhook secret.
create or replace function public.ring_call(p_callee uuid, p_video boolean default false)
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

  -- Only friends can ring you, and never across a block.
  if not exists (
    select 1 from public.friendships f
    where f.status = 'accepted'
      and ((f.requester = me and f.addressee = p_callee) or (f.requester = p_callee and f.addressee = me))
  ) then
    return false;
  end if;
  if public.block_between(p_callee) then return false; end if;

  -- ponytail: 6 rings a minute per caller; a person can't redial faster than
  -- that, a script can. Per-pair limits if one caller ever spams many people.
  if not public.rl_hit('ring:' || me::text, 6, 60) then return false; end if;

  select decrypted_secret into secret from vault.decrypted_secrets where name = 'push_webhook_secret';
  if secret is null then return false; end if;
  select decrypted_secret into base from vault.decrypted_secrets where name = 'functions_base_url';
  base := coalesce(base, 'https://wsdslkxdoqwspjfozwvl.supabase.co/functions/v1');

  perform net.http_post(
    url := base || '/send-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    body := jsonb_build_object('call', jsonb_build_object(
      'caller', me, 'callee', p_callee, 'video', coalesce(p_video, false)))
  );
  return true;
end $$;

alter function public.ring_call(uuid, boolean) owner to postgres;
revoke all on function public.ring_call(uuid, boolean) from public, anon;
grant execute on function public.ring_call(uuid, boolean) to authenticated;
