-- ============================================================
-- SI BRIDGES — consolidated schema fix
-- Run THIS single file in Supabase SQL Editor if reports/tasks
-- are failing with "column does not exist" or RLS errors.
-- Everything is idempotent (IF NOT EXISTS / OR REPLACE / DROP+CREATE).
-- ============================================================

-- ---------- 1) detections: review + photo columns ----------
alter table public.detections
  add column if not exists reviewed_at timestamptz,
  add column if not exists review_note text,
  add column if not exists ai_severity severity,
  add column if not exists ai_confidence int,
  add column if not exists image_label text,
  add column if not exists image_url text;

-- ---------- 2) cleaning_tasks: evidence/verification columns ----------
alter table public.cleaning_tasks
  add column if not exists notes text,
  add column if not exists evidence_url text,
  add column if not exists evidence_uploaded boolean not null default false,
  add column if not exists verified boolean not null default false,
  add column if not exists verified_by uuid references public.profiles(id);

-- ---------- 3) citizen report insert policy ----------
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'detections'
      and policyname = 'citizen insert reports'
  ) then
    create policy "citizen insert reports" on public.detections
      for insert to authenticated
      with check (source = 'citizen_report' and status = 'new');
  end if;
end $$;

-- ---------- 4) photo storage bucket + policies ----------
insert into storage.buckets (id, name, public)
values ('detection-images', 'detection-images', true)
on conflict (id) do nothing;

drop policy if exists "auth upload detection images" on storage.objects;
create policy "auth upload detection images" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'detection-images');

drop policy if exists "public read detection images" on storage.objects;
create policy "public read detection images" on storage.objects
  for select using (bucket_id = 'detection-images');

-- ---------- 5) only admin may change truck assignment ----------
create or replace function public.enforce_admin_dispatch()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.truck_id is distinct from old.truck_id
      or new.team is distinct from old.team)
     and not public.is_admin() then
    raise exception 'Only admin can assign trucks to cleaning tasks';
  end if;
  return new;
end $$;

drop trigger if exists cleaning_tasks_admin_dispatch on public.cleaning_tasks;
create trigger cleaning_tasks_admin_dispatch
  before update on public.cleaning_tasks
  for each row execute function public.enforce_admin_dispatch();

-- ---------- 6) realtime ----------
do $$
begin
  perform pg_notify('pgrst', 'reload schema');
exception when others then null;
end $$;
