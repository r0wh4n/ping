-- Settings: a name and a photo friends see next to the @handle.
--
-- display_name is free text (the @handle stays the login and the link).
-- avatar is the photo's path in the public avatars bucket, never a URL: the
-- check pins it to the person's own folder, so a profile can't make friends'
-- apps load a picture (or a tracking pixel) from anywhere else.
alter table public.profiles
  add column if not exists display_name text not null default '',
  add column if not exists avatar text;
alter table public.profiles
  add constraint profiles_display_name_len check (char_length(display_name) <= 40),
  add constraint profiles_avatar_own_path check (avatar ~ ('^' || id::text || '/[0-9]{1,20}\.jpg$'));

-- Photos are public on purpose (shown on /u/ pages to people who aren't
-- friends yet), so the bucket serves them without a policy. Writing, and the
-- reads that removing a file needs, stay inside the person's own folder.
-- account-delete empties the folder when the account goes.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 2097152, array['image/jpeg'])
on conflict (id) do nothing;

create policy avatars_own_read on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
create policy avatars_own_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
create policy avatars_own_delete on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
