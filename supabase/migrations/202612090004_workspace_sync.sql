-- Keep batch membership and observation details on the document itself.
do $$
begin
  if exists (
    select from information_schema.columns
    where table_schema = 'public' and table_name = 'documents' and column_name = 'batch_id'
  ) then
    execute 'update public.documents set metadata = metadata || jsonb_build_object(''batchId'', batch_id)
      where batch_id is not null and not (metadata ? ''batchId'')';
    execute 'alter table public.documents alter column batch_id drop not null';
  end if;
  if to_regclass('public.document_identity_observations') is not null then
    execute 'update public.documents d set metadata = d.metadata || jsonb_build_object(''identityObservations'', old.evidence)
      from (select document_id, jsonb_agg(evidence order by ordinal) evidence
        from public.document_identity_observations group by document_id) old
      where old.document_id = d.id and not (d.metadata ? ''identityObservations'')';
  end if;
end $$;

-- Keep primary keys for Studio edits while removing application-table deletion blockers.
do $$
declare constraint_record record;
begin
  for constraint_record in
    select c.relname, p.conname from pg_constraint p
    join pg_class c on c.oid = p.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and p.contype in ('f', 'c', 'u')
      and c.relname in ('patients','gp_users','documents','document_batches','document_extractions',
        'document_identity_observations','filing_reviews','filing_receipts','document_audit_events')
  loop
    execute format('alter table public.%I drop constraint %I', constraint_record.relname, constraint_record.conname);
  end loop;
end $$;


create or replace function public.samantha_read_workspace()
returns table (version integer, state jsonb)
language sql stable set search_path = public, pg_temp as $$
  select v.version, jsonb_build_object(
    'patients', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'dob', dob, 'source', source)
      || jsonb_strip_nulls(jsonb_build_object('address', address, 'mobileNumber', mobile_number, 'phoneNumber', phone_number, 'email', email)) order by id) from patients), '[]'::jsonb),
    'doctors', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'source', source)
      || jsonb_strip_nulls(jsonb_build_object('phoneNumber', phone_number, 'email', email)) order by id) from gp_users), '[]'::jsonb),
    'documents', coalesce((
      select jsonb_agg(d.metadata || jsonb_build_object(
        'id', d.id, 'batchId', coalesce(d.metadata->>'batchId', d.id::text), 'name', d.filename, 'mime', d.mime_type,
        'hash', d.sha256, 'size', d.byte_size, 'status', d.status,
        'createdAt', to_char(d.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'activity', coalesce((select jsonb_agg(a.event order by ordinal) from document_audit_events a where a.document_id = d.id), '[]'::jsonb)
      )
      || coalesce((select jsonb_object_agg(key, value) from jsonb_each(
          jsonb_build_object('extraction', e.fields, 'extractionMethod', e.method, 'filing', r.fields, 'receipt', f.payload)
        ) where value <> 'null'::jsonb), '{}'::jsonb)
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

  perform set_config('samantha.snapshot_write', 'on', true);

  -- Replace the document snapshot in one database transaction.
  delete from filing_receipts where document_id in (select row.document_id from filing_receipts row);
  delete from filing_reviews where document_id in (select row.document_id from filing_reviews row);
  delete from document_audit_events where document_id in (select row.document_id from document_audit_events row);
  delete from document_extractions where document_id in (select row.document_id from document_extractions row);
  delete from documents where id in (select d.id from documents d);
  -- Remove assessment records superseded by reconciliation. Practice records belong to the practice directory.
  delete from patients
    where source = 'assessment'
      and not exists (select 1 from jsonb_array_elements(p_state->'patients') as item where item->>'id' = patients.id);
  delete from gp_users
    where source = 'assessment'
      and not exists (select 1 from jsonb_array_elements(p_state->'doctors') as item where item->>'id' = gp_users.id);

  -- Queue snapshots initialise new directory rows. Subsequent directory edits stay in PostgreSQL.
  insert into patients (id, name, dob, source, address, mobile_number, phone_number, email)
    select item->>'id', item->>'name', (item->>'dob')::date,
      coalesce(item->>'source', case when item->>'id' like 'p-%' then 'demo' else 'practice' end),
      nullif(btrim(item->>'address'), ''), nullif(btrim(item->>'mobileNumber'), ''),
      nullif(btrim(item->>'phoneNumber'), ''), nullif(btrim(item->>'email'), '')
    from jsonb_array_elements(p_state->'patients') as item
    on conflict (id) do nothing;
  insert into gp_users (id, name, source, phone_number, email)
    select item->>'id', item->>'name',
      coalesce(item->>'source', case when item->>'id' like 'gp-%' then 'demo' else 'practice' end),
      nullif(btrim(item->>'phoneNumber'), ''), nullif(btrim(item->>'email'), '')
    from jsonb_array_elements(p_state->'doctors') as item
    on conflict (id) do nothing;


  insert into documents (id, filename, mime_type, sha256, byte_size, created_at, status, queue_position, metadata)
    select (item->>'id')::uuid, item->>'name', item->>'mime', item->>'hash',
      (item->>'size')::integer, (item->>'createdAt')::timestamptz, item->>'status', ordinal,
      item - array['id','name','mime','hash','size','createdAt','status',
        'extraction','extractionMethod','filing','receipt','activity']
    from jsonb_array_elements(p_state->'documents') with ordinality as d(item, ordinal);
  insert into document_extractions (document_id, method, fields)
    select (item->>'id')::uuid, item->>'extractionMethod', item->'extraction'
    from jsonb_array_elements(p_state->'documents') as item
    where item->>'extractionMethod' is not null or item->>'extraction' is not null;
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
  perform set_config('samantha.snapshot_write', 'off', true);
  return new_version;
end;
$$;

-- Direct Studio changes must invalidate the workspace snapshot too.
create or replace function public.samantha_mark_external_edit()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_setting('samantha.snapshot_write', true) is distinct from 'on' then
    update samantha_store_version set version = version + 1 where id = 1 and initialized;
  end if;
  return null;
end $$;

revoke all on function public.samantha_mark_external_edit() from public;

do $$
declare tab text;
begin
  foreach tab in array array['patients','gp_users','documents','document_extractions',
    'filing_reviews','filing_receipts','document_audit_events'] loop
    execute format('drop trigger if exists samantha_external_edit on public.%I', tab);
    execute format('create trigger samantha_external_edit after insert or update or delete or truncate
      on public.%I for each statement execute function public.samantha_mark_external_edit()', tab);
  end loop;
end $$;

