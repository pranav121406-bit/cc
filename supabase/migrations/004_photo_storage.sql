-- 004_photo_storage.sql
-- Adds private photo proof storage, metadata tracking, quotas, retention helpers,
-- and updated RPCs for photo-based dare completion proof.
-- Safe for existing production data (no drops/resets of user tables).

-- 1. Storage & quota configuration on settings
alter table public.settings
  add column if not exists max_photo_bytes int not null default 524288,
  add column if not exists max_photos_per_participant int not null default 5,
  add column if not exists photo_retention_days int not null default 30;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'settings_photo_limits_chk'
  ) then
    alter table public.settings
      add constraint settings_photo_limits_chk
      check (
        max_photo_bytes between 51200 and 2097152
        and max_photos_per_participant between 1 and 20
        and photo_retention_days between 1 and 365
      ) not valid;
  end if;
end $$;

-- 2. Dare proofs metadata table
create table if not exists public.dare_proofs (
  id uuid primary key default gen_random_uuid(),
  dare_id uuid not null references public.dares(id) on delete cascade,
  uploader_id uuid not null references public.profiles(id) on delete cascade,
  storage_bucket text not null default 'dare-proofs' check (storage_bucket = 'dare-proofs'),
  storage_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes int not null check (size_bytes > 0 and size_bytes <= 2097152),
  width int check (width is null or (width between 1 and 4096)),
  height int check (height is null or (height between 1 and 4096)),
  sha256 text,
  status text not null default 'active' check (status in ('active', 'replaced', 'deleted')),
  created_at timestamptz not null default now()
);

create unique index if not exists idx_dare_proofs_active_dare
  on public.dare_proofs (dare_id)
  where status = 'active';

create index if not exists idx_dare_proofs_uploader_status
  on public.dare_proofs (uploader_id, status);

create index if not exists idx_dare_proofs_status_created
  on public.dare_proofs (status, created_at);

-- 3. RLS & privileges on dare_proofs
alter table public.dare_proofs enable row level security;

revoke all on public.dare_proofs from public, anon, authenticated;
grant select on public.dare_proofs to authenticated;
grant all on public.dare_proofs to service_role;

drop policy if exists dp_select on public.dare_proofs;
create policy dp_select on public.dare_proofs
  for select
  using (
    public.is_staff()
    or (
      uploader_id = auth.uid()
      and exists (
        select 1 from public.profiles me
        where me.id = auth.uid() and me.status = 'approved'
      )
    )
  );

-- 4. Private storage bucket & storage.objects RLS (guarded for non-Supabase local Postgres tests)
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values (
      'dare-proofs',
      'dare-proofs',
      false,
      524288,
      array['image/jpeg', 'image/png', 'image/webp']
    )
    on conflict (id) do update
      set public = false,
          file_size_limit = 524288,
          allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];
  end if;
end $$;

do $$
begin
  if to_regclass('storage.objects') is not null then
    execute 'drop policy if exists dp_obj_select on storage.objects';
    execute $pol$
      create policy dp_obj_select on storage.objects
        for select
        to authenticated
        using (
          bucket_id = 'dare-proofs'
          and (
            public.is_staff()
            or (
              (storage.foldername(name))[1] = auth.uid()::text
              and exists (
                select 1 from public.profiles me
                where me.id = auth.uid() and me.status = 'approved'
              )
            )
          )
        )
    $pol$;

    execute 'drop policy if exists dp_obj_insert on storage.objects';
    execute $pol$
      create policy dp_obj_insert on storage.objects
        for insert
        to authenticated
        with check (
          bucket_id = 'dare-proofs'
          and (storage.foldername(name))[1] = auth.uid()::text
          and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|jpeg|png|webp)$'
          and exists (
            select 1 from public.profiles me
            where me.id = auth.uid() and me.status = 'approved'
          )
          and exists (
            select 1 from public.dares d
            where d.id::text = (storage.foldername(name))[2]
              and d.receiver_id = auth.uid()
              and d.status in ('accepted', 'changes_requested')
              and (d.deadline is null or d.deadline >= now())
          )
          and (
            select count(*) from public.dare_proofs dp
            where dp.uploader_id = auth.uid() and dp.status = 'active'
          ) < coalesce((select max_photos_per_participant from public.settings where id = 1), 5)
        )
    $pol$;

    execute 'drop policy if exists dp_obj_delete on storage.objects';
    execute $pol$
      create policy dp_obj_delete on storage.objects
        for delete
        to authenticated
        using (
          bucket_id = 'dare-proofs'
          and public.is_admin()
        )
    $pol$;
  end if;
end $$;

-- 5. RPC: Register validated photo proof metadata
create or replace function public.register_dare_proof(
  p_dare_id uuid,
  p_storage_path text,
  p_mime_type text,
  p_size_bytes int,
  p_width int default null,
  p_height int default null,
  p_sha256 text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s public.settings;
  d public.dares;
  v_proof_id uuid;
  v_expected_prefix text;
  v_active_count int;
begin
  select * into s from public.settings where id = 1;

  -- Serialize per-participant uploads to enforce quotas atomically
  perform 1
  from public.profiles
  where id = auth.uid() and status = 'approved'
  for update;

  if not found then
    raise exception 'Not approved';
  end if;

  if p_mime_type not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'Unsupported image type';
  end if;

  if p_size_bytes is null or p_size_bytes <= 0 or p_size_bytes > s.max_photo_bytes then
    raise exception 'Image exceeds maximum allowed size of % bytes', s.max_photo_bytes;
  end if;

  v_expected_prefix := auth.uid()::text || '/' || p_dare_id::text || '/';
  if p_storage_path is null
     or left(p_storage_path, char_length(v_expected_prefix)) <> v_expected_prefix
     or p_storage_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|jpeg|png|webp)$' then
    raise exception 'Invalid storage path';
  end if;

  select * into d
  from public.dares
  where id = p_dare_id and receiver_id = auth.uid()
  for update;

  if not found then
    raise exception 'Dare not found';
  end if;

  if d.deadline is not null and d.deadline < now() then
    raise exception 'Dare deadline has elapsed';
  end if;

  if d.status not in ('accepted', 'changes_requested') then
    raise exception 'Photo proof cannot be uploaded in current dare status';
  end if;

  -- Mark any prior active proof for this dare as replaced
  update public.dare_proofs
  set status = 'replaced'
  where dare_id = p_dare_id and status = 'active';

  select count(*) into v_active_count
  from public.dare_proofs
  where uploader_id = auth.uid() and status = 'active';

  if v_active_count >= s.max_photos_per_participant then
    raise exception 'Photo upload quota reached (max % active photos)', s.max_photos_per_participant;
  end if;

  insert into public.dare_proofs (
    dare_id, uploader_id, storage_path, mime_type, size_bytes, width, height, sha256, status
  )
  values (
    p_dare_id, auth.uid(), p_storage_path, p_mime_type, p_size_bytes, p_width, p_height, p_sha256, 'active'
  )
  returning id into v_proof_id;

  return v_proof_id;
end;
$$;

-- 6. Update respond_dare to allow photo proof (with optional caption) or text proof
drop function if exists public.respond_dare(uuid, text, text);
create or replace function public.respond_dare(p_id uuid, p_action text, p_text text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  ns text;
  d public.dares;
  v_note text := trim(coalesce(p_text, ''));
  v_has_photo boolean;
begin
  if not exists (
    select 1 from public.profiles
    where id = auth.uid() and status = 'approved'
  ) then
    raise exception 'Not approved';
  end if;

  ns := case p_action
    when 'accept' then 'accepted'
    when 'decline' then 'declined'
    when 'submit' then 'submitted'
    else null
  end;

  if ns is null then
    raise exception 'Invalid action';
  end if;

  select * into d
  from public.dares
  where id = p_id and receiver_id = auth.uid()
  for update;

  if not found then
    raise exception 'Dare not found';
  end if;

  if d.deadline is not null
     and d.deadline < now()
     and d.status in ('delivered', 'accepted', 'changes_requested') then
    update public.dares set status = 'expired' where id = p_id;
    insert into public.dare_history (dare_id, actor, action, note)
    values (p_id, auth.uid(), 'expired', 'Deadline elapsed');
    return 'expired';
  end if;

  if ns = 'submitted' then
    select exists(
      select 1 from public.dare_proofs
      where dare_id = p_id and status = 'active'
    ) into v_has_photo;

    if not v_has_photo and char_length(v_note) < 3 then
      raise exception 'Please provide at least 3 characters of completion proof or attach a photo';
    end if;
  end if;

  if not (
    (ns in ('accepted', 'declined') and d.status = 'delivered')
    or (ns = 'submitted' and d.status in ('accepted', 'changes_requested'))
  ) then
    raise exception 'Action not allowed for current dare status';
  end if;

  update public.dares
  set status = ns,
      response = case
        when char_length(v_note) > 0 then left(v_note, 1000)
        when ns = 'submitted' and v_has_photo then '[Photo proof attached]'
        else ''
      end
  where id = p_id;

  insert into public.dare_history (dare_id, actor, action, note)
  values (
    p_id,
    auth.uid(),
    ns,
    case when char_length(v_note) > 0 then left(v_note, 1000) else null end
  );

  insert into public.notifications (user_id, body)
  values (d.giver_id, 'Your dare was ' || ns);

  return ns;
end;
$$;

-- 7. Update my_received_dares and moderation_dares to include active photo proof metadata
drop function if exists public.my_received_dares();
create or replace function public.my_received_dares()
returns table (
  id uuid,
  title text,
  description text,
  category text,
  difficulty text,
  deadline timestamptz,
  status text,
  response text,
  proof_path text,
  proof_mime text,
  proof_size_bytes int
)
language sql
security definer
set search_path = public, pg_temp
as $$
  select
    d.id,
    d.title,
    d.description,
    d.category,
    d.difficulty,
    d.deadline,
    case
      when d.deadline is not null
        and d.deadline < now()
        and d.status in ('delivered', 'accepted', 'changes_requested')
      then 'expired'
      else d.status
    end as status,
    d.response,
    dp.storage_path as proof_path,
    dp.mime_type as proof_mime,
    dp.size_bytes as proof_size_bytes
  from public.dares d
  left join public.dare_proofs dp
    on dp.dare_id = d.id and dp.status = 'active'
  where d.receiver_id = auth.uid()
    and d.status in ('delivered', 'accepted', 'declined', 'submitted', 'completed', 'changes_requested', 'expired')
    and exists (
      select 1 from public.profiles me
      where me.id = auth.uid() and me.status = 'approved'
    )
  order by d.created_at desc;
$$;

drop function if exists public.moderation_dares(text, int, int);
create or replace function public.moderation_dares(
  p_status text default 'pending_approval',
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id uuid,
  title text,
  description text,
  category text,
  difficulty text,
  deadline timestamptz,
  status text,
  response text,
  created_at timestamptz,
  giver_name text,
  receiver_name text,
  proof_path text,
  proof_mime text,
  proof_size_bytes int
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_staff() then
    raise exception 'forbidden';
  end if;

  return query
  select
    d.id,
    d.title,
    d.description,
    d.category,
    d.difficulty,
    d.deadline,
    d.status,
    d.response,
    d.created_at,
    gp.full_name as giver_name,
    rp.full_name as receiver_name,
    dp.storage_path as proof_path,
    dp.mime_type as proof_mime,
    dp.size_bytes as proof_size_bytes
  from public.dares d
  join public.profiles gp on gp.id = d.giver_id
  join public.profiles rp on rp.id = d.receiver_id
  left join public.dare_proofs dp on dp.dare_id = d.id and dp.status = 'active'
  where d.status = p_status
  order by d.created_at asc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

-- 8. Admin storage capacity & orphan cleanup RPCs
create or replace function public.storage_usage_summary()
returns table (
  active_photos bigint,
  replaced_photos bigint,
  active_bytes bigint,
  total_bytes bigint,
  max_photo_bytes int,
  max_photos_per_participant int,
  photo_retention_days int
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    raise exception 'forbidden';
  end if;

  return query
  select
    count(*) filter (where dp.status = 'active') as active_photos,
    count(*) filter (where dp.status = 'replaced') as replaced_photos,
    coalesce(sum(dp.size_bytes) filter (where dp.status = 'active'), 0)::bigint as active_bytes,
    coalesce(sum(dp.size_bytes) filter (where dp.status in ('active', 'replaced')), 0)::bigint as total_bytes,
    s.max_photo_bytes,
    s.max_photos_per_participant,
    s.photo_retention_days
  from public.settings s
  left join public.dare_proofs dp on true
  where s.id = 1
  group by s.max_photo_bytes, s.max_photos_per_participant, s.photo_retention_days;
end;
$$;

create or replace function public.list_cleanup_proofs(p_older_than_hours int default 24)
returns table (
  id uuid,
  storage_path text,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    raise exception 'forbidden';
  end if;

  return query
  select dp.id, dp.storage_path, dp.status, dp.created_at
  from public.dare_proofs dp
  where dp.status = 'replaced'
    and dp.created_at < now() - make_interval(hours => greatest(coalesce(p_older_than_hours, 24), 0))
  order by dp.created_at asc
  limit 200;
end;
$$;

create or replace function public.mark_proofs_deleted(p_ids uuid[])
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count int;
begin
  if not public.is_admin() then
    raise exception 'forbidden';
  end if;

  update public.dare_proofs
  set status = 'deleted'
  where id = any(coalesce(p_ids, array[]::uuid[]))
    and status in ('active', 'replaced');

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- 9. Explicit RPC permissions
revoke all on function public.register_dare_proof(uuid, text, text, int, int, int, text) from public, anon;
revoke all on function public.respond_dare(uuid, text, text) from public, anon;
revoke all on function public.my_received_dares() from public, anon;
revoke all on function public.moderation_dares(text, int, int) from public, anon;
revoke all on function public.storage_usage_summary() from public, anon;
revoke all on function public.list_cleanup_proofs(int) from public, anon;
revoke all on function public.mark_proofs_deleted(uuid[]) from public, anon;

grant execute on function public.register_dare_proof(uuid, text, text, int, int, int, text) to authenticated;
grant execute on function public.respond_dare(uuid, text, text) to authenticated;
grant execute on function public.my_received_dares() to authenticated;
grant execute on function public.moderation_dares(text, int, int) to authenticated;
grant execute on function public.storage_usage_summary() to authenticated;
grant execute on function public.list_cleanup_proofs(int) to authenticated;
grant execute on function public.mark_proofs_deleted(uuid[]) to authenticated;
