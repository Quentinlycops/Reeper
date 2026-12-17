-- Reeper — agenda des travaux (espace commune).
-- Une ligne = une intervention planifiée sur un Reep : date, heure facultative,
-- attribuée à une personne (assignee_type = 'agent') ou à tout un service
-- (assignee_type = 'service'). Annuler des travaux ne supprime rien : le
-- statut passe à « Annulé ».
-- À coller dans Supabase > SQL Editor > Run. Peut être relancé sans risque.

create table if not exists works (
  id text primary key,
  commune text not null,
  reep_id text,
  reep_title text default '',
  place text default '',
  date text not null,               -- AAAA-MM-JJ
  time text default '',             -- HH:MM ou vide (toute la journée)
  assignee_type text default 'agent',
  assignee_key text,                -- compte de la personne (accounts.key)
  service text default '',
  note text default '',
  status text default 'Planifié',   -- Planifié | Fait | Annulé
  created_by text default '',
  created_by_key text,
  created_at bigint,
  done_at bigint,
  done_by text default '',
  history jsonb default '[]'::jsonb,
  updated_at bigint default 0
);

create index if not exists works_commune_date on works (commune, date);

-- Mêmes droits que les tables principales : lecture, ajout, mise à jour ; pas de suppression.
alter table works enable row level security;
drop policy if exists "public read" on works;
drop policy if exists "public write" on works;
drop policy if exists "public update" on works;
create policy "public read" on works for select using (true);
create policy "public write" on works for insert with check (true);
create policy "public update" on works for update using (true) with check (true);
grant select, insert, update on table works to anon, authenticated, service_role;
