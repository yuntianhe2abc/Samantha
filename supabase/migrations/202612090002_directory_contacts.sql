alter table public.patients
  add column if not exists address text,
  add column if not exists mobile_number text,
  add column if not exists phone_number text,
  add column if not exists email text;

alter table public.gp_users
  add column if not exists phone_number text,
  add column if not exists email text;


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

