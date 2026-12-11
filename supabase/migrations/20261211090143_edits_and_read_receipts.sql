-- Edit your own messages, and read receipts you can turn off.

-- ── Edits ──
-- Until now messages_update let a sender or a DM recipient change any column:
-- a recipient could rewrite what you said, and a sender could re-point a row
-- at someone who isn't their friend. This guard keeps who a message is from,
-- to and about fixed, and lets only the sender change the text, for 15
-- minutes. The server stamps edited_at so the other side always sees "edited".
-- Disappearing timers, snap views and "save to chat" keep working as before.
alter table public.messages add column if not exists edited_at timestamptz;

create or replace function public.guard_message_update() returns trigger
  language plpgsql set search_path = public
as $$
begin
  if auth.uid() is null then return new; end if; -- service role and cron

  if (new.sender, new.recipient, new.group_id, new.created_at, new.reply_to, new.poll_id,
      new.image_path, new.audio_path, new.video_path, new.audio_secs, new.ephemeral)
     is distinct from
     (old.sender, old.recipient, old.group_id, old.created_at, old.reply_to, old.poll_id,
      old.image_path, old.audio_path, old.video_path, old.audio_secs, old.ephemeral) then
    raise exception 'A message keeps its sender, recipient and attachments.' using errcode = '42501';
  end if;

  if (new.body, new.enc, new.edited_at) is distinct from (old.body, old.enc, old.edited_at) then
    if auth.uid() is distinct from old.sender then
      raise exception 'Only the sender can edit a message.' using errcode = '42501';
    end if;
    if coalesce(old.body, '') = '' or old.poll_id is not null or old.ephemeral then
      raise exception 'Only text messages can be edited.' using errcode = '42501';
    end if;
    if old.created_at < now() - interval '15 minutes' then
      raise exception 'Messages can be edited for 15 minutes.' using errcode = '42501';
    end if;
    new.edited_at := now();
  end if;

  return new;
end $$;

-- Fires whatever the caller's grants; nobody needs to call it directly.
revoke all on function public.guard_message_update() from public, anon, authenticated;

drop trigger if exists messages_guard_update on public.messages;
create trigger messages_guard_update before update on public.messages
  for each row execute function public.guard_message_update();

-- ── Read receipts ──
-- On by default. Off works both ways, like other messengers: nobody sees when
-- you've read, and you don't see when they have. The server still keeps your
-- own read position, because unread badges need it.
alter table public.profiles add column if not exists read_receipts boolean not null default true;

-- DMs: the friend's read position is visible only when both of you share them.
drop policy if exists "thread_reads_select_other" on public.thread_reads;
create policy "thread_reads_select_other" on public.thread_reads for select to authenticated
  using (
    other = auth.uid()
    and (select p.read_receipts from public.profiles p where p.id = thread_reads.owner)
    and (select p.read_receipts from public.profiles p where p.id = auth.uid())
  );

-- Groups: one read position per member.
create table if not exists public.group_reads (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  last_read timestamptz not null default now(),
  primary key (group_id, user_id)
);
alter table public.group_reads enable row level security;
revoke all on public.group_reads from anon;

create policy "group_reads_insert" on public.group_reads for insert to authenticated
  with check (user_id = auth.uid() and public.is_group_member(group_id, auth.uid()));
create policy "group_reads_update" on public.group_reads for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_group_member(group_id, auth.uid()));
create policy "group_reads_select" on public.group_reads for select to authenticated
  using (
    user_id = auth.uid()
    or (
      public.is_group_member(group_id, auth.uid())
      and (select p.read_receipts from public.profiles p where p.id = group_reads.user_id)
      and (select p.read_receipts from public.profiles p where p.id = auth.uid())
    )
  );
