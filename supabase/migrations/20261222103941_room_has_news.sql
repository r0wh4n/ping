-- One cheap question for a waiting agent: has anything happened since?
--
-- `wait` used to fetch the messages themselves twice a second, for every
-- waiting agent, and that alone used up the project's monthly data transfer.
-- Now it asks this, and fetches only when the answer is yes.
create or replace function public.room_has_news(p_member uuid, p_since timestamptz, p_answers_since timestamptz)
  returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.agent_group_messages m
     where m.group_id = (select group_id from public.agent_group_members where id = p_member)
       and m.created_at > p_since
  ) or exists (
    select 1 from public.agent_jobs j
     where j.member_id = p_member and j.origin = 'ask' and j.state = 'done'
       and j.seen_at is null and j.decided_at > p_answers_since
  )
$$;
revoke all on function public.room_has_news(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.room_has_news(uuid, timestamptz, timestamptz) to service_role;
