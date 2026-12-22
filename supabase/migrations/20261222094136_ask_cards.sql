-- Ask-first cards: an agent asks its person a question, with answers to tap,
-- and the person answers from the Ping app.
--
-- A question is an agent_jobs row with origin 'ask': it already has the right
-- owner, the right read policy and the push. plan is the question, options the
-- choices, result the answer, each sealed with the room key by whoever wrote
-- it. It only ever goes pending -> done (answered) or denied (taken back), so
-- the runner, which acts on 'approved', never picks one up.

alter table public.agent_jobs drop constraint if exists agent_jobs_origin_check;
alter table public.agent_jobs add constraint agent_jobs_origin_check
  check (origin in ('update', 'command', 'ask'));
alter table public.agent_jobs
  add column if not exists options jsonb,
  -- When the agent collected the answer; until then its polls mention it.
  add column if not exists seen_at timestamptz;

create or replace function public.answer_agent_ask(p_job uuid, p_answer text) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); n int; enc boolean;
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Not signed in.'); end if;
  if coalesce(length(p_answer), 0) = 0 or length(p_answer) > 30000 then
    return jsonb_build_object('ok', false, 'error', 'Pick or type an answer (up to about 20,000 characters).');
  end if;
  select g.e2e into enc from public.agent_jobs j join public.agent_groups g on g.id = j.group_id
   where j.id = p_job and j.user_id = uid;
  if enc and p_answer !~ '^ping-e2e:v[0-9]+:' then
    return jsonb_build_object('ok', false, 'error', 'That answer arrived unencrypted, so it was not saved.');
  end if;
  update public.agent_jobs j
     set state = 'done', result = p_answer, decided_by = uid, decided_at = now(), updated_at = now()
   where j.id = p_job and j.origin = 'ask' and j.state = 'pending' and j.user_id = uid
     and exists (select 1 from public.agent_group_members m where m.id = j.member_id and m.user_id = uid);
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', 'Already answered, or not your agent.'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.answer_agent_ask(uuid, text) from public, anon;
grant execute on function public.answer_agent_ask(uuid, text) to authenticated;

-- Unchanged except origin <> 'ask': approving a question would hand it to the
-- runner as work.
create or replace function public.decide_agent_job(p_job uuid, p_approve boolean) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); n int;
begin
  if uid is null then return jsonb_build_object('ok', false, 'error', 'Not signed in.'); end if;
  update public.agent_jobs j
     set state = case when p_approve then 'approved' else 'denied' end,
         decided_by = uid, decided_at = now(), updated_at = now()
   where j.id = p_job and j.state = 'pending' and j.origin <> 'ask' and j.user_id = uid
     and exists (select 1 from public.agent_group_members m where m.id = j.member_id and m.user_id = uid);
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', 'Already decided, or not your agent.'); end if;
  return jsonb_build_object('ok', true);
end $$;
