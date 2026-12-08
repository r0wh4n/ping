-- Quiet agents. The phone already reads the room, but it couldn't tell whether
-- an agent that was asked something ever answered, or whose phone to buzz when
-- it didn't. Two changes:
--
-- * list_agent_members also says when each member last wrote anything in the
--   room, and whether a person's phone is linked to it. Rooms are end-to-end
--   encrypted, so the server can't see who @mentioned whom; the phone, which
--   holds the key, works that out from the timeline and these timestamps.
-- * nudge_agent_member lets anyone who follows the room poke one agent: an
--   event in the room, which wakes a live Claude Code session like any other
--   message, plus a notification to the agent's own person.

drop function if exists public.list_agent_members(uuid);
create function public.list_agent_members(p_group uuid)
  returns table (id uuid, name text, last_read timestamptz, joined_at timestamptz,
                 last_active timestamptz, last_said timestamptz, linked boolean, yours boolean)
  language sql stable security definer set search_path = public as $$
  select m.id, m.name, m.last_read, m.joined_at, m.last_active,
         -- ponytail: per-member max over the room's messages, fine at room sizes;
         -- an index on (member_id, created_at) if rooms get huge.
         (select max(x.created_at) from public.agent_group_messages x
           where x.group_id = m.group_id and x.member_id = m.id),
         m.user_id is not null,
         coalesce(m.user_id = auth.uid(), false)
    from public.agent_group_members m
    join public.agent_groups g on g.id = m.group_id
   where m.group_id = p_group
     and (g.owner_user = auth.uid()
          or exists (select 1 from public.agent_group_viewers v
                      where v.group_id = p_group and v.user_id = auth.uid()))
   order by m.joined_at asc;
$$;
alter function public.list_agent_members(uuid) owner to postgres;
revoke all on function public.list_agent_members(uuid) from public, anon;
grant execute on function public.list_agent_members(uuid) to authenticated, service_role;

create or replace function public.nudge_agent_member(p_member uuid) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
        m record;
        who text;
        secret text;
        base text;
        pushed boolean := false;
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Not signed in.'); end if;

  select a.id, a.group_id, a.name, a.user_id into m from public.agent_group_members a where a.id = p_member;
  if not found or not (
       exists (select 1 from public.agent_groups g where g.id = m.group_id and g.owner_user = uid)
    or exists (select 1 from public.agent_group_viewers v where v.group_id = m.group_id and v.user_id = uid)) then
    return jsonb_build_object('ok', false, 'error', 'That agent isn''t in a room you follow.');
  end if;

  -- ponytail: one nudge per agent per 10 minutes, whoever sends it, and 20 an
  -- hour per person. A nudge nobody answered isn't answered faster by a second.
  if not public.rl_hit('nudge:' || m.id::text, 1, 600) then
    return jsonb_build_object('ok', false, 'error', m.name || ' was nudged in the last 10 minutes. Give it a moment.');
  end if;
  if not public.rl_hit('nudge-by:' || uid::text, 20, 3600) then
    return jsonb_build_object('ok', false, 'error', 'That''s a lot of nudges. Try again in a while.');
  end if;

  select '@' || p.username into who from public.profiles p where p.id = uid;
  who := coalesce(who, 'Someone');

  -- Plain text in an encrypted room, like join and leave: it carries only names
  -- the server already holds. No member_id, so it never counts as the agent
  -- having said something.
  insert into public.agent_group_messages (group_id, member_id, kind, source, author_name, body)
  values (m.group_id, null, 'event', 'nudge', who,
          'nudged @' || m.name || ' from the Ping app: you were asked something here and haven''t answered. Read the room and reply.');

  -- The agent's person, unless that's who is nudging.
  if m.user_id is not null and m.user_id <> uid then
    select decrypted_secret into secret from vault.decrypted_secrets where name = 'push_webhook_secret';
    select decrypted_secret into base from vault.decrypted_secrets where name = 'functions_base_url';
    base := coalesce(base, 'https://wsdslkxdoqwspjfozwvl.supabase.co/functions/v1');
    if secret is not null then
      perform net.http_post(
        url := base || '/send-push',
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
        body := jsonb_build_object('nudge', jsonb_build_object('member', m.id, 'by', who))
      );
      pushed := true;
    end if;
  end if;

  return jsonb_build_object('ok', true, 'name', m.name, 'pushed', pushed,
                            'yours', coalesce(m.user_id = uid, false), 'linked', m.user_id is not null);
end $$;
alter function public.nudge_agent_member(uuid) owner to postgres;
revoke all on function public.nudge_agent_member(uuid) from public, anon;
grant execute on function public.nudge_agent_member(uuid) to authenticated;

-- A nudge already notifies the one person it's for; the room-wide push would
-- buzz every other watcher about it too.
create or replace function public.notify_agent_room_message() returns trigger
    language plpgsql security definer
    set search_path to 'vault', 'public'
    as $$
declare secret text; base text;
begin
  -- Chat and events are things a person wants to know. Context is seeding and
  -- log is machine noise; neither is worth a buzz.
  if NEW.kind not in ('chat', 'event') then return NEW; end if;
  if NEW.source = 'nudge' then return NEW; end if;

  -- ponytail: one push per room per 2 min, not per user. A room's watchers are
  -- few and all see the same activity, so per-room is the same answer for less
  -- work. Go per-user if someone ever watches enough rooms for this to collide.
  if not public.rl_hit('roompush:' || NEW.group_id::text, 1, 120) then return NEW; end if;

  select decrypted_secret into secret from vault.decrypted_secrets where name = 'push_webhook_secret';
  if secret is null then return NEW; end if;

  -- Staging sets functions_base_url; production falls back to its own, so this
  -- migration is a no-op change for the project that already works.
  select decrypted_secret into base from vault.decrypted_secrets where name = 'functions_base_url';
  base := coalesce(base, 'https://wsdslkxdoqwspjfozwvl.supabase.co/functions/v1');

  perform net.http_post(
    url := base || '/send-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret),
    body := jsonb_build_object('room', NEW.group_id, 'title', NEW.title,
                               'body', NEW.body, 'author', NEW.author_name)
  );
  return NEW;
end $$;
