-- Reeper — schéma complet, en un seul script, pour un nouveau projet Supabase vide.
-- Regroupe supabase-schema.sql et tous les scripts ajoutés ensuite, plus ce que
-- l'application utilise mais qui manquait aux scripts du dépôt (reeps.abuse,
-- table contacts). Les droits d'accès sont ceux de la base d'origine :
-- lecture / ajout / mise à jour publics ; suppression interdite sur les
-- tables principales, autorisée sur les tables de configuration commune.
-- À coller dans Supabase > SQL Editor > Run. Peut être relancé sans risque.

create table if not exists accounts (
  key text primary key,
  type text not null,
  username text unique not null,
  password text not null,
  display_name text not null,
  first_name text,
  last_name text,
  email text,
  phone text default '',
  address text default '',
  initials text,
  av_bg text,
  role text,
  status text,
  commune text,
  points integer default 0,
  pending_commune text,
  is_primary boolean default false,
  redeemed jsonb default '[]'::jsonb,
  service text,
  notify_by_email boolean,
  personal_journal jsonb default '[]'::jsonb,
  updated_at bigint default 0
);

create table if not exists reeps (
  id text primary key,
  title text,
  path jsonb,
  leaf text,
  cat text,
  service text,
  status text,
  commune text,
  place text,
  address text,
  lat double precision,
  lon double precision,
  description text,
  photo_url text,
  photos jsonb,
  close_photo_url text,
  close_note text,
  agents_in jsonb,
  assigned_to jsonb default '[]'::jsonb,
  reporter_account text,
  created_at bigint,
  closed_at bigint,
  deleted boolean default false,
  deleted_at bigint,
  timeline jsonb,
  points_awarded integer default 0,
  abuse jsonb,
  updated_at bigint default 0
);

create table if not exists messages (
  id text primary key,
  from_key text,
  to_key text,
  to_group text,
  text text,
  when_ts bigint,
  read boolean default false,
  reep text,
  transfer boolean default false,
  file text,
  files jsonb,
  contact text,
  read_by jsonb,
  updated_at bigint default 0
);

create table if not exists groups (
  id text primary key,
  name text,
  members jsonb,
  created_by text,
  created_when bigint,
  updated_at bigint default 0
);

create table if not exists communes_meta (
  name text primary key,
  code text unique,
  center jsonb,
  zip jsonb default '[]'::jsonb,
  reep_order integer,
  updated_at bigint default 0
);

create table if not exists contracts (
  commune text primary key,
  tier text,
  annual_amount numeric default 0,
  contract_start bigint,
  status text,
  renewal_date bigint,
  contacts jsonb default '[]'::jsonb,
  budget_total numeric default 0,
  budget_projects jsonb default '[]'::jsonb,
  postal_address text default '',
  contract_file_url text,
  contract_file_name text,
  satisfaction integer,
  invoices jsonb default '[]'::jsonb,
  journal jsonb default '[]'::jsonb,
  documents jsonb default '[]'::jsonb,
  updated_at bigint default 0
);

create table if not exists commune_config (
  commune text primary key,
  general jsonb default '{}'::jsonb,
  cats_off jsonb default '[]'::jsonb,
  cat_overrides jsonb default '{}'::jsonb,
  cat_extra jsonb default '[]'::jsonb,
  services jsonb default '[]'::jsonb,
  status_visible jsonb default '[]'::jsonb,
  status_extra jsonb default '[]'::jsonb,
  messages jsonb default '{}'::jsonb,
  updated_at bigint default 0
);

create table if not exists contacts (
  id text primary key,
  kind text default 'person',
  first_name text default '',
  last_name text default '',
  company text default '',
  company_number text default '',
  job_title text default '',
  phone text default '',
  mobile text default '',
  email text default '',
  street text default '',
  zip text default '',
  city text default '',
  country text default 'Suisse',
  website text default '',
  tags jsonb default '[]'::jsonb,
  notes text default '',
  history jsonb default '[]'::jsonb,
  commune text default '',
  created_at bigint,
  updated_at bigint default 0
);

-- Agenda des travaux (voir aussi supabase-works-schema.sql).
create table if not exists works (
  id text primary key,
  commune text not null,
  reep_id text,
  reep_title text default '',
  place text default '',
  date text not null,
  time text default '',
  assignee_type text default 'agent',
  assignee_key text,
  service text default '',
  note text default '',
  status text default 'Planifié',
  created_by text default '',
  created_by_key text,
  created_at bigint,
  done_at bigint,
  done_by text default '',
  history jsonb default '[]'::jsonb,
  updated_at bigint default 0
);

-- Droits d'accès (pas d'authentification serveur dans le prototype).
do $$
declare t text;
begin
  -- Tables principales : lecture, ajout, mise à jour ; jamais de suppression.
  foreach t in array array['accounts','reeps','messages','groups','works'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists "public access" on %I', t);
    execute format('drop policy if exists "public read" on %I', t);
    execute format('drop policy if exists "public write" on %I', t);
    execute format('drop policy if exists "public update" on %I', t);
    execute format('create policy "public read" on %I for select using (true)', t);
    execute format('create policy "public write" on %I for insert with check (true)', t);
    execute format('create policy "public update" on %I for update using (true) with check (true)', t);
  end loop;
  -- Configuration commune et carnet de contacts : le Gérant peut aussi supprimer.
  foreach t in array array['communes_meta','contracts','commune_config','contacts'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists "public access" on %I', t);
    execute format('drop policy if exists "public read" on %I', t);
    execute format('drop policy if exists "public write" on %I', t);
    execute format('drop policy if exists "public update" on %I', t);
    execute format('create policy "public access" on %I for all using (true) with check (true)', t);
  end loop;
end $$;

-- Autorisations d'accès par l'API publique (comme dans la base d'origine).
-- Les nouveaux projets Supabase ne les donnent plus automatiquement :
-- sans elles, le site reçoit « permission denied ». Les règles ci-dessus
-- (RLS) continuent de limiter ce qui est permis, suppression comprise.
grant usage on schema public to anon, authenticated, service_role;
grant all on table accounts, reeps, messages, groups, works, communes_meta, contracts, commune_config, contacts to anon, authenticated, service_role;
