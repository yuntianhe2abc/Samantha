create table if not exists public.samantha_store_version (
  id smallint primary key check (id = 1),
  version integer not null default 0,
  initialized boolean not null default false
);
insert into public.samantha_store_version (id) values (1) on conflict do nothing;

create table if not exists public.patients (
  id text primary key,
  name text not null,
  dob date,
  source text not null check (source in ('demo', 'assessment', 'practice')),
  check (length(trim(name)) > 0)
);
create index if not exists patients_name_dob on public.patients (name, dob);

create table if not exists public.gp_users (
  id text primary key,
  name text not null,
  source text not null check (source in ('demo', 'assessment', 'practice')),
  check (length(trim(name)) > 0)
);

create table if not exists public.document_batches (
  id uuid primary key,
  created_at timestamptz not null
);

create table if not exists public.documents (
  id uuid primary key,
  batch_id uuid not null references public.document_batches,
  filename text not null,
  mime_type text not null,
  sha256 text not null check (length(sha256) = 64),
  byte_size integer not null check (byte_size > 0),
  created_at timestamptz not null,
  status text not null check (status in ('queued', 'processing', 'review', 'approved', 'filed', 'failed', 'trash')),
  queue_position bigint not null,
  metadata jsonb not null
);
create index if not exists documents_status_position on public.documents (status, queue_position);
create index if not exists documents_sha256 on public.documents (sha256);

create table if not exists public.document_extractions (
  document_id uuid primary key references public.documents,
  method text,
  fields jsonb
);

create table if not exists public.document_identity_observations (
  document_id uuid not null references public.documents,
  ordinal bigint not null,
  kind text not null check (kind in ('patient', 'gp')),
  patient_id text references public.patients,
  gp_id text references public.gp_users,
  page_number integer check (page_number > 0),
  evidence jsonb not null,
  check ((kind = 'patient' and patient_id is not null and gp_id is null)
      or (kind = 'gp' and gp_id is not null and patient_id is null)),
  primary key (document_id, ordinal)
);

create table if not exists public.filing_reviews (
  document_id uuid primary key references public.documents,
  patient_id text not null references public.patients,
  gp_id text references public.gp_users,
  report_date date not null,
  category text not null,
  inbox text not null,
  storage_folder text not null,
  fields jsonb not null
);

create table if not exists public.filing_receipts (
  document_id uuid primary key references public.documents,
  receipt_id text not null unique,
  filed_at timestamptz not null,
  payload jsonb not null
);

create table if not exists public.document_audit_events (
  document_id uuid not null references public.documents,
  ordinal bigint not null,
  occurred_at timestamptz not null,
  actor text not null,
  action text not null,
  event jsonb not null,
  primary key (document_id, ordinal)
);

create or replace function public.samantha_read_workspace()
returns table (version integer, state jsonb)
language sql stable set search_path = public, pg_temp as $$
  select v.version, jsonb_build_object(
    'patients', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'dob', dob, 'source', source) order by id) from patients), '[]'::jsonb),
    'doctors', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'source', source) order by id) from gp_users), '[]'::jsonb),
    'documents', coalesce((
      select jsonb_agg(d.metadata || jsonb_build_object(
        'id', d.id, 'batchId', d.batch_id, 'name', d.filename, 'mime', d.mime_type,
        'hash', d.sha256, 'size', d.byte_size, 'status', d.status,
        'createdAt', to_char(d.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'activity', coalesce((select jsonb_agg(a.event order by ordinal) from document_audit_events a where a.document_id = d.id), '[]'::jsonb)
      )
      || coalesce((select jsonb_object_agg(key, value) from jsonb_each(
          jsonb_build_object('extraction', e.fields, 'extractionMethod', e.method, 'filing', r.fields, 'receipt', f.payload)
        ) where value <> 'null'::jsonb), '{}'::jsonb)
      || coalesce((select jsonb_build_object('identityObservations', jsonb_agg(o.evidence order by ordinal))
            from document_identity_observations o where o.document_id = d.id having count(*) > 0), '{}'::jsonb)
      order by d.queue_position)
      from documents d
      left join document_extractions e on e.document_id = d.id
      left join filing_reviews r on r.document_id = d.id
      left join filing_receipts f on f.document_id = d.id
    ), '[]'::jsonb)
  ) from samantha_store_version v where v.id = 1 and v.initialized;
$$;

create or replace function public.samantha_write_workspace(p_expected_version integer, p_state jsonb)
returns integer
language plpgsql set search_path = public, pg_temp as $$
declare new_version integer;
begin
  update samantha_store_version set version = version + 1, initialized = true
    where id = 1 and (case when initialized then version = p_expected_version else p_expected_version is null end)
    returning version into new_version;
  if new_version is null then
    raise exception 'Workspace changed. Reload before writing.' using errcode = '40001';
  end if;

  -- This MVP owns one workspace. Replace its snapshot in one database transaction.
  delete from filing_receipts;
  delete from filing_reviews;
  delete from document_identity_observations;
  delete from document_audit_events;
  delete from document_extractions;
  delete from documents;
  delete from document_batches;
  delete from patients;
  delete from gp_users;

  insert into patients (id, name, dob, source)
    select item->>'id', item->>'name', (item->>'dob')::date,
      coalesce(item->>'source', case when item->>'id' like 'p-%' then 'demo' else 'practice' end)
    from jsonb_array_elements(p_state->'patients') as item;
  insert into gp_users (id, name, source)
    select item->>'id', item->>'name',
      coalesce(item->>'source', case when item->>'id' like 'gp-%' then 'demo' else 'practice' end)
    from jsonb_array_elements(p_state->'doctors') as item;
  insert into document_batches (id, created_at)
    select (item->>'batchId')::uuid, min((item->>'createdAt')::timestamptz)
    from jsonb_array_elements(p_state->'documents') as item group by 1;
  insert into documents (id, batch_id, filename, mime_type, sha256, byte_size, created_at, status, queue_position, metadata)
    select (item->>'id')::uuid, (item->>'batchId')::uuid, item->>'name', item->>'mime', item->>'hash',
      (item->>'size')::integer, (item->>'createdAt')::timestamptz, item->>'status', ordinal,
      item - array['id','batchId','name','mime','hash','size','createdAt','status',
        'extraction','extractionMethod','filing','receipt','activity','identityObservations']
    from jsonb_array_elements(p_state->'documents') with ordinality as d(item, ordinal);
  insert into document_extractions (document_id, method, fields)
    select (item->>'id')::uuid, item->>'extractionMethod', item->'extraction'
    from jsonb_array_elements(p_state->'documents') as item
    where item->>'extractionMethod' is not null or item->>'extraction' is not null;
  insert into document_identity_observations (document_id, ordinal, kind, patient_id, gp_id, page_number, evidence)
    select (item->>'id')::uuid, ordinal, evidence->>'kind', evidence->>'patientId', evidence->>'doctorId',
      (evidence->>'page')::integer, evidence
    from jsonb_array_elements(p_state->'documents') as item
    cross join lateral jsonb_array_elements(item->'identityObservations') with ordinality as o(evidence, ordinal);
  insert into filing_reviews (document_id, patient_id, gp_id, report_date, category, inbox, storage_folder, fields)
    select (item->>'id')::uuid, fields->>'patientId', nullif(fields->>'doctorId', ''), (fields->>'reportDate')::date,
      fields->>'category', fields->>'inbox', fields->>'folder', fields
    from jsonb_array_elements(p_state->'documents') as item
    cross join lateral (select item->'filing' as fields) as r where fields is not null;
  insert into filing_receipts (document_id, receipt_id, filed_at, payload)
    select (item->>'id')::uuid, item->'receipt'->>'id', (item->'receipt'->>'filedAt')::timestamptz, item->'receipt'
    from jsonb_array_elements(p_state->'documents') as item where item->>'receipt' is not null;
  insert into document_audit_events (document_id, ordinal, occurred_at, actor, action, event)
    select (item->>'id')::uuid, ordinal, (event->>'at')::timestamptz, event->>'actor', event->>'action', event
    from jsonb_array_elements(p_state->'documents') as item
    cross join lateral jsonb_array_elements(item->'activity') with ordinality as a(event, ordinal);
  return new_version;
end;
$$;

do $$
declare tab text;
begin
  foreach tab in array array['samantha_store_version','patients','gp_users','document_batches','documents',
    'document_extractions','document_identity_observations','filing_reviews','filing_receipts','document_audit_events'] loop
    execute format('alter table public.%I enable row level security', tab);
    if exists (select from pg_roles where rolname = 'service_role') then
      execute format('revoke all on public.%I from anon, authenticated', tab);
      execute format('grant select, insert, update, delete on public.%I to service_role', tab);
    end if;
  end loop;
  revoke all on function public.samantha_read_workspace() from public;
  revoke all on function public.samantha_write_workspace(integer, jsonb) from public;
  if exists (select from pg_roles where rolname = 'service_role') then
    revoke all on function public.samantha_read_workspace() from anon, authenticated;
    revoke all on function public.samantha_write_workspace(integer, jsonb) from anon, authenticated;
    grant execute on function public.samantha_read_workspace() to service_role;
    grant execute on function public.samantha_write_workspace(integer, jsonb) to service_role;
  end if;
end $$;
