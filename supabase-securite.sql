-- Reeper — sécurité de la base (18/12/2026)
-- À coller en entier dans Supabase > SQL Editor > Run (projet vhvugbgjqhgwjyvsukds).
-- Le script peut être exécuté plusieurs fois sans risque. Il ne supprime aucun Reep,
-- aucun message et aucun compte.
--
-- Ce qu'il fait :
--  1. Les mots de passe (chiffrés) quittent la table publique des comptes et vont dans
--     une table privée, illisible depuis le site. La vérification passe par le serveur.
--  2. Un mot de passe ne peut plus être remplacé en écrivant dans la table des comptes :
--     il faut connaître l'ancien (fonction reeper_change_password).
--  3. Le type d'un compte (citoyen, agent, gérant) ne peut plus être modifié après coup.
--  4. Aucune suppression ni remise à zéro possible depuis le site sur les comptes,
--     Reeps, messages, groupes et agenda.

create extension if not exists pgcrypto with schema extensions;

-- 1. Table privée des mots de passe -------------------------------------------
create table if not exists public.account_secrets (
  key text primary key,
  password text not null,
  updated_at timestamptz not null default now()
);
alter table public.account_secrets enable row level security;
revoke all on table public.account_secrets from anon, authenticated;
-- Aucune règle RLS : personne ne peut la lire ni l'écrire depuis le site.

insert into public.account_secrets (key, password)
select key, password from public.accounts
where password is not null and password <> ''
on conflict (key) do nothing;

update public.accounts set password = '' where password is not null and password <> '';

-- 2 et 3. Garde-fou sur toute écriture dans la table des comptes ----------------
create or replace function public.reeper_accounts_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.password is not null and new.password <> '' then
    -- Seul le premier mot de passe d'un compte est enregistré ainsi (création du compte).
    insert into public.account_secrets (key, password) values (new.key, new.password)
    on conflict (key) do nothing;
  end if;
  new.password := '';
  if tg_op = 'UPDATE' then
    new.key := old.key;
    new.type := old.type;
  end if;
  return new;
end;
$$;

drop trigger if exists reeper_accounts_guard on public.accounts;
create trigger reeper_accounts_guard
before insert or update on public.accounts
for each row execute function public.reeper_accounts_guard();

-- Vérification d'un mot de passe (le site envoie l'empreinte SHA-256 de ce qui a été tapé).
create or replace function public.reeper_check_password(p_username text, p_hash text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.accounts a
    join public.account_secrets s on s.key = a.key
    where lower(a.username) = lower(trim(p_username))
      and (
        lower(s.password) = lower(p_hash)
        or encode(extensions.digest(convert_to(trim(s.password), 'UTF8'), 'sha256'), 'hex') = lower(p_hash)
      )
  );
$$;

-- Changement de mot de passe : seulement si l'ancien est correct.
create or replace function public.reeper_change_password(p_key text, p_old_hash text, p_new_hash text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare ok boolean;
begin
  if p_new_hash is null or p_new_hash !~ '^[0-9a-fA-F]{64}$' then
    return false;
  end if;
  select exists (
    select 1 from public.account_secrets s
    where s.key = p_key
      and (
        lower(s.password) = lower(p_old_hash)
        or encode(extensions.digest(convert_to(trim(s.password), 'UTF8'), 'sha256'), 'hex') = lower(p_old_hash)
      )
  ) into ok;
  if not ok then
    return false;
  end if;
  update public.account_secrets set password = lower(p_new_hash), updated_at = now() where key = p_key;
  return true;
end;
$$;

revoke all on function public.reeper_check_password(text, text) from public;
revoke all on function public.reeper_change_password(text, text, text) from public;
revoke all on function public.reeper_accounts_guard() from public, anon, authenticated;
grant execute on function public.reeper_check_password(text, text) to anon, authenticated;
grant execute on function public.reeper_change_password(text, text, text) to anon, authenticated;

-- 4. Pas de suppression depuis le site sur les tables principales -----------------
do $$
declare t text;
begin
  foreach t in array array['accounts','reeps','messages','groups','works'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('drop policy if exists "public access" on public.%I', t);
      execute format('drop policy if exists "public delete" on public.%I', t);
      execute format('drop policy if exists "public read" on public.%I', t);
      execute format('drop policy if exists "public write" on public.%I', t);
      execute format('drop policy if exists "public update" on public.%I', t);
      execute format('create policy "public read" on public.%I for select using (true)', t);
      execute format('create policy "public write" on public.%I for insert with check (true)', t);
      execute format('create policy "public update" on public.%I for update using (true) with check (true)', t);
      execute format('grant select, insert, update on table public.%I to anon, authenticated', t);
      execute format('revoke delete, truncate on table public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

-- Contrôle : doit afficher 0 mot de passe visible et le nombre de mots de passe protégés.
select
  (select count(*) from public.accounts where coalesce(password, '') <> '') as mots_de_passe_visibles,
  (select count(*) from public.account_secrets) as mots_de_passe_proteges;
