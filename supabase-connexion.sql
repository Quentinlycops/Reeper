-- Reeper — vraie connexion côté serveur (18/12/2026)
-- À coller en entier dans Supabase > SQL Editor > Run (projet vhvugbgjqhgwjyvsukds),
-- APRÈS supabase-securite.sql (déjà exécuté le 18/12). Peut être relancé sans risque.
-- Ne supprime aucune donnée.
--
-- Principe : se connecter (nom d'utilisateur + mot de passe) crée une session côté
-- serveur et renvoie un jeton. Le site envoie ce jeton avec chaque requête
-- (en-tête « x-reeper-token »). La base sait alors QUI demande, et les règles
-- ci-dessous décident ce que chacun peut lire et modifier :
--   - visiteur non connecté : les communes, leurs réglages et les Reeps publics ;
--     il peut envoyer un Reep anonyme et créer un compte ;
--   - citoyen : en plus, son compte, ses Reeps, ses messages, la liste des agents ;
--   - agent : tout ce qui concerne SA commune (Reeps, agenda, contacts, comptes) ;
--     l'administrateur de la commune gère en plus les agents et les réglages ;
--   - gérant : tout.

create extension if not exists pgcrypto with schema extensions;

-- 1. Sessions -------------------------------------------------------------------
create table if not exists public.reeper_sessions (
  token text primary key,
  account_key text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days'
);
create index if not exists reeper_sessions_account on public.reeper_sessions (account_key);
alter table public.reeper_sessions enable row level security;
revoke all on table public.reeper_sessions from anon, authenticated;

create table if not exists public.reeper_login_attempts (
  username text not null,
  at timestamptz not null default now()
);
create index if not exists reeper_login_attempts_user on public.reeper_login_attempts (username, at);
alter table public.reeper_login_attempts enable row level security;
revoke all on table public.reeper_login_attempts from anon, authenticated;

-- 2. Qui fait la requête ? --------------------------------------------------------
create or replace function public.reeper_token()
returns text language sql stable as $$
  select nullif(coalesce(current_setting('request.headers', true), '{}')::json ->> 'x-reeper-token', '');
$$;

create or replace function public.reeper_me_key()
returns text language sql stable security definer set search_path = public as $$
  select s.account_key
  from public.reeper_sessions s
  join public.accounts a on a.key = s.account_key and a.status = 'active'
  where s.token = public.reeper_token() and s.expires_at > now()
  limit 1;
$$;

create or replace function public.reeper_me_type()
returns text language sql stable security definer set search_path = public as $$
  select type from public.accounts where key = public.reeper_me_key();
$$;

create or replace function public.reeper_me_commune()
returns text language sql stable security definer set search_path = public as $$
  select commune from public.accounts where key = public.reeper_me_key() and type = 'agent';
$$;

create or replace function public.reeper_is_gerant()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select type = 'gerant' from public.accounts where key = public.reeper_me_key()), false);
$$;

create or replace function public.reeper_is_admin_of(c text)
returns boolean language sql stable security definer set search_path = public as $$
  select c is not null and exists (
    select 1 from public.accounts
    where key = public.reeper_me_key() and type = 'agent' and commune = c and role ilike '%administra%'
  );
$$;

-- Gérant, ou agent de cette commune.
create or replace function public.reeper_is_staff_of(c text)
returns boolean language sql stable security definer set search_path = public as $$
  select public.reeper_is_gerant() or (c is not null and public.reeper_me_commune() = c);
$$;

create or replace function public.reeper_in_group(g text)
returns boolean language sql stable security definer set search_path = public as $$
  select g is not null and exists (
    select 1 from public.groups
    where id = g and (created_by = public.reeper_me_key() or coalesce(members, '[]'::jsonb) ? public.reeper_me_key())
  );
$$;

-- Les citoyens qui ont signalé un Reep dans la commune de l'agent.
create or replace function public.reeper_is_reporter_in_my_commune(k text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.reeps where reporter_account = k and commune = public.reeper_me_commune());
$$;

-- 3. Connexion, déconnexion, création de compte --------------------------------------
create or replace function public.reeper_password_ok(p_key text, p_hash text)
returns boolean language sql stable security definer set search_path = public, extensions as $$
  select exists (
    select 1 from public.account_secrets s
    where s.key = p_key and (
      lower(s.password) = lower(p_hash)
      or encode(extensions.digest(convert_to(trim(s.password), 'UTF8'), 'sha256'), 'hex') = lower(p_hash)
    )
  );
$$;

create or replace function public.reeper_login(p_username text, p_hash text)
returns json language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  acc public.accounts;
  tok text;
  uname text := lower(trim(coalesce(p_username, '')));
begin
  delete from public.reeper_login_attempts where at < now() - interval '1 day';
  if (select count(*) from public.reeper_login_attempts where username = uname and at > now() - interval '15 minutes') >= 10 then
    return json_build_object('ok', false, 'error', 'locked');
  end if;
  select * into acc from public.accounts where lower(username) = uname or (position('@' in uname) > 0 and lower(email) = uname) limit 1;
  if acc.key is null or not public.reeper_password_ok(acc.key, p_hash) then
    insert into public.reeper_login_attempts (username) values (uname);
    return json_build_object('ok', false, 'error', 'bad');
  end if;
  if acc.status = 'pending' then
    return json_build_object('ok', false, 'error', 'pending');
  end if;
  if acc.status <> 'active' then
    return json_build_object('ok', false, 'error', 'bad');
  end if;
  delete from public.reeper_login_attempts where username = uname;
  delete from public.reeper_sessions where expires_at < now();
  tok := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.reeper_sessions (token, account_key) values (tok, acc.key);
  acc.password := '';
  return json_build_object('ok', true, 'token', tok, 'account', row_to_json(acc));
end;
$$;

create or replace function public.reeper_logout()
returns void language sql volatile security definer set search_path = public as $$
  delete from public.reeper_sessions where token = public.reeper_token();
$$;

-- Compte de la session en cours (null si le jeton est absent, expiré ou révoqué).
create or replace function public.reeper_session()
returns json language sql stable security definer set search_path = public as $$
  select row_to_json(a) from (
    select key, type, username, '' as password, display_name, first_name, last_name, email, phone, address,
           initials, av_bg, role, status, commune, points, pending_commune, is_primary, redeemed,
           service, notify_by_email, personal_journal, updated_at
    from public.accounts where key = public.reeper_me_key()
  ) a;
$$;

-- Création de compte depuis le site (citoyen, ou agent avec un code commune).
create or replace function public.reeper_signup(p jsonb)
returns json language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  v_email text := lower(trim(coalesce(p ->> 'email', '')));
  v_first text := trim(coalesce(p ->> 'first_name', ''));
  v_last text := trim(coalesce(p ->> 'last_name', ''));
  v_hash text := lower(coalesce(p ->> 'password_hash', ''));
  v_code text := upper(trim(coalesce(p ->> 'commune_code', '')));
  v_commune text;
  v_uname text;
  v_base text;
  v_key text;
  n int := 1;
  bootstrap boolean := false;
  acc public.accounts;
  tok text;
begin
  if v_first = '' or v_last = '' or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then
    return json_build_object('ok', false, 'error', 'invalid');
  end if;
  if v_hash !~ '^[0-9a-f]{64}$' then
    return json_build_object('ok', false, 'error', 'password');
  end if;
  if exists (select 1 from public.accounts where lower(email) = v_email) then
    return json_build_object('ok', false, 'error', 'email');
  end if;
  if v_code <> '' then
    select name into v_commune from public.communes_meta where upper(code) = v_code;
    if v_commune is null then
      return json_build_object('ok', false, 'error', 'code');
    end if;
    bootstrap := not exists (select 1 from public.accounts where type = 'agent' and commune = v_commune and status = 'active');
  end if;
  v_base := lower(trim(coalesce(nullif(p ->> 'username', ''), split_part(v_email, '@', 1))));
  v_uname := v_base;
  while exists (select 1 from public.accounts where lower(username) = v_uname) loop
    n := n + 1; v_uname := v_base || n;
  end loop;
  v_key := coalesce(nullif(p ->> 'key', ''), 'acc_' || encode(extensions.gen_random_bytes(6), 'hex'));
  while exists (select 1 from public.accounts where key = v_key) loop
    v_key := v_key || '_' || encode(extensions.gen_random_bytes(2), 'hex');
  end loop;

  insert into public.accounts (key, type, username, password, display_name, first_name, last_name, email, phone, address,
                               initials, av_bg, role, status, commune, points, pending_commune, is_primary, redeemed, updated_at)
  values (v_key,
          case when v_commune is null then 'citizen' else 'agent' end,
          v_uname, '', trim(v_first || ' ' || v_last), v_first, v_last, v_email,
          trim(coalesce(p ->> 'phone', '')), trim(coalesce(p ->> 'address', '')),
          coalesce(p ->> 'initials', ''), coalesce(p ->> 'av_bg', '#1B2A41'),
          case when v_commune is null then 'Espace citoyen' when bootstrap then 'Agent commune · Administrateur' else 'Agent' end,
          case when v_commune is null or bootstrap then 'active' else 'pending' end,
          v_commune, 0, null, false, '[]'::jsonb,
          (extract(epoch from now()) * 1000)::bigint)
  returning * into acc;
  insert into public.account_secrets (key, password) values (v_key, v_hash)
  on conflict (key) do update set password = excluded.password, updated_at = now();

  if acc.status = 'active' then
    tok := encode(extensions.gen_random_bytes(32), 'hex');
    insert into public.reeper_sessions (token, account_key) values (tok, acc.key);
  end if;
  acc.password := '';
  return json_build_object('ok', true, 'token', tok, 'pending', acc.status = 'pending', 'account', row_to_json(acc));
end;
$$;

-- Un citoyen connecté saisit un code commune : il devient administrateur si la commune
-- n'a encore aucun agent, sinon sa demande attend la validation de l'administrateur.
create or replace function public.reeper_request_commune(p_code text)
returns json language plpgsql volatile security definer set search_path = public as $$
declare
  me text := public.reeper_me_key();
  v_commune text;
begin
  if me is null or public.reeper_me_type() <> 'citizen' then
    return json_build_object('ok', false, 'error', 'auth');
  end if;
  select name into v_commune from public.communes_meta where upper(code) = upper(trim(coalesce(p_code, '')));
  if v_commune is null then
    return json_build_object('ok', false, 'error', 'code');
  end if;
  if not public.reeper_commune_has_agents(v_commune) then
    update public.accounts set type = 'agent', commune = v_commune, role = 'Agent commune · Administrateur',
      status = 'active', pending_commune = null, updated_at = (extract(epoch from now()) * 1000)::bigint
    where key = me;
    return json_build_object('ok', true, 'commune', v_commune, 'bootstrap', true);
  end if;
  update public.accounts set pending_commune = v_commune, updated_at = (extract(epoch from now()) * 1000)::bigint where key = me;
  return json_build_object('ok', true, 'commune', v_commune, 'bootstrap', false);
end;
$$;

-- Le changement de mot de passe exige désormais d'être connecté (soi-même, ou le gérant).
create or replace function public.reeper_change_password(p_key text, p_old_hash text, p_new_hash text)
returns boolean language plpgsql volatile security definer set search_path = public, extensions as $$
begin
  if public.reeper_me_key() is distinct from p_key and not public.reeper_is_gerant() then
    return false;
  end if;
  if p_new_hash is null or p_new_hash !~ '^[0-9a-fA-F]{64}$' then
    return false;
  end if;
  if not public.reeper_password_ok(p_key, p_old_hash) then
    return false;
  end if;
  update public.account_secrets set password = lower(p_new_hash), updated_at = now() where key = p_key;
  return true;
end;
$$;

-- 4. Garde-fou sur les comptes (remplace celui du matin) ----------------------------
create or replace function public.reeper_store_secret(p_key text, p_password text)
returns void language sql volatile security definer set search_path = public as $$
  insert into public.account_secrets (key, password) values (p_key, p_password) on conflict (key) do nothing;
$$;

create or replace function public.reeper_username_taken(p_username text, p_key text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.accounts where lower(username) = lower(p_username) and key <> p_key);
$$;

create or replace function public.reeper_commune_has_agents(c text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.accounts where type = 'agent' and commune = c and status = 'active');
$$;

create or replace function public.reeper_accounts_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  -- rôle de la requête d'origine (« anon » pour le site), même dans une fonction « security definer »
  api boolean := coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated');
  me text;
  base text;
  n int := 1;
  allowed boolean;
begin
  if new.password is not null and new.password <> '' then
    insert into public.account_secrets (key, password) values (new.key, new.password) on conflict (key) do nothing;
  end if;
  new.password := '';
  if not api then
    return new;
  end if;
  me := public.reeper_me_key();

  if tg_op = 'INSERT' then
    -- Nom d'utilisateur déjà pris par un autre compte : on ajoute un numéro.
    base := new.username;
    while public.reeper_username_taken(new.username, new.key) loop
      n := n + 1; new.username := base || n;
    end loop;
    if new.type = 'gerant' and not public.reeper_is_gerant() then
      new.type := 'citizen'; new.role := 'Espace citoyen';
    end if;
    return new;
  end if;

  -- UPDATE
  new.key := old.key;
  if new.username is distinct from old.username and public.reeper_username_taken(new.username, new.key) then
    new.username := old.username;
  end if;
  if public.reeper_is_gerant() then
    return new;
  end if;
  new.is_primary := old.is_primary;

  if new.type is distinct from old.type or new.role is distinct from old.role
     or new.status is distinct from old.status or new.commune is distinct from old.commune then
    allowed :=
      -- l'administrateur de la commune valide ou gère ses agents
      (public.reeper_is_admin_of(coalesce(old.commune, old.pending_commune))
        and new.type in ('agent', 'citizen') and (new.commune is null or public.reeper_is_admin_of(new.commune)))
      -- (le passage d'un citoyen en agent avec un code commune passe par reeper_request_commune)
      false;
    if not allowed then
      new.type := old.type; new.role := old.role; new.status := old.status; new.commune := old.commune;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists reeper_accounts_guard on public.accounts;
create trigger reeper_accounts_guard
before insert or update on public.accounts
for each row execute function public.reeper_accounts_guard();

-- 5. Règles d'accès par table ------------------------------------------------------
do $$
declare t text; p record;
begin
  foreach t in array array['accounts','reeps','messages','groups','works','communes_meta','contracts','commune_config','contacts'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
        execute format('drop policy %I on public.%I', p.policyname, t);
      end loop;
      execute format('grant select, insert, update on table public.%I to anon, authenticated', t);
      execute format('revoke truncate on table public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

-- Comptes
create policy "lire comptes" on public.accounts for select using (
  key = public.reeper_me_key()
  or public.reeper_is_gerant()
  or (public.reeper_me_commune() is not null and (
        commune = public.reeper_me_commune()
        or pending_commune = public.reeper_me_commune()
        or type = 'gerant'
        or public.reeper_is_reporter_in_my_commune(key)))
  -- annuaire du personnel (agents et gérants actifs), visible par toute personne connectée
  or (public.reeper_me_key() is not null and type in ('agent', 'gerant') and status = 'active')
);
-- (Le site enregistre par « insertion ou mise à jour » : la règle d'ajout doit aussi
-- accepter les lignes que la personne a le droit de modifier.)
create policy "creer comptes" on public.accounts for insert with check (
  public.reeper_is_gerant()
  or (type = 'agent' and public.reeper_is_admin_of(commune))
  or key = public.reeper_me_key()
  or public.reeper_is_admin_of(pending_commune)
  or (type = 'citizen' and public.reeper_is_reporter_in_my_commune(key))
);
create policy "modifier comptes" on public.accounts for update using (
  key = public.reeper_me_key()
  or public.reeper_is_gerant()
  or public.reeper_is_admin_of(commune)
  or public.reeper_is_admin_of(pending_commune)
  or (type = 'citizen' and public.reeper_is_reporter_in_my_commune(key))
) with check (true);
revoke delete on table public.accounts from anon, authenticated;

-- Reeps : lisibles publiquement (comme sur le site), écrits par la commune concernée.
create policy "lire reeps" on public.reeps for select using (true);
create policy "creer reeps" on public.reeps for insert with check (
  reporter_account is null
  or reporter_account = public.reeper_me_key()
  or public.reeper_is_staff_of(commune)
);
create policy "modifier reeps" on public.reeps for update using (
  public.reeper_is_staff_of(commune)
  or (reporter_account is not null and reporter_account = public.reeper_me_key())
) with check (
  public.reeper_is_staff_of(commune)
  or (reporter_account is not null and reporter_account = public.reeper_me_key())
  -- une commune peut transférer un Reep à une autre commune
  or public.reeper_me_commune() is not null
);
revoke delete on table public.reeps from anon, authenticated;

-- Messages : seulement les personnes concernées (et le gérant pour le support Reeper).
create policy "lire messages" on public.messages for select using (
  from_key = public.reeper_me_key()
  or to_key = public.reeper_me_key()
  or public.reeper_in_group(to_group)
  or (to_key = 'reeper_support' and public.reeper_is_gerant())
);
create policy "envoyer messages" on public.messages for insert with check (
  from_key = public.reeper_me_key()
  or to_key = public.reeper_me_key()
  or public.reeper_in_group(to_group)
  or public.reeper_is_gerant()
);
create policy "modifier messages" on public.messages for update using (
  from_key = public.reeper_me_key()
  or to_key = public.reeper_me_key()
  or public.reeper_in_group(to_group)
  or (to_key = 'reeper_support' and public.reeper_is_gerant())
) with check (true);
revoke delete on table public.messages from anon, authenticated;

-- Groupes de discussion
create policy "lire groupes" on public.groups for select using (
  created_by = public.reeper_me_key() or coalesce(members, '[]'::jsonb) ? public.reeper_me_key()
);
create policy "creer groupes" on public.groups for insert with check (
  created_by = public.reeper_me_key() or coalesce(members, '[]'::jsonb) ? public.reeper_me_key()
);
create policy "modifier groupes" on public.groups for update using (
  created_by = public.reeper_me_key() or coalesce(members, '[]'::jsonb) ? public.reeper_me_key()
) with check (true);
revoke delete on table public.groups from anon, authenticated;

-- Agenda des travaux
do $$ begin
  if to_regclass('public.works') is not null then
    execute 'create policy "lire agenda" on public.works for select using (public.reeper_is_staff_of(commune))';
    execute 'create policy "creer agenda" on public.works for insert with check (public.reeper_is_staff_of(commune))';
    execute 'create policy "modifier agenda" on public.works for update using (public.reeper_is_staff_of(commune)) with check (public.reeper_is_staff_of(commune))';
    execute 'revoke delete on table public.works from anon, authenticated';
  end if;
end $$;

-- Communes : la table complète (avec le code d'inscription) n'est lisible que par le gérant
-- et par les agents de la commune ; le public lit la vue communes_public, sans les codes.
create policy "lire communes" on public.communes_meta for select using (public.reeper_is_staff_of(name));
create or replace view public.communes_public as
  select name, center, zip, reep_order from public.communes_meta;
grant select on public.communes_public to anon, authenticated;
create policy "creer communes" on public.communes_meta for insert with check (public.reeper_is_gerant());
create policy "modifier communes" on public.communes_meta for update using (public.reeper_is_gerant()) with check (true);
create policy "supprimer communes" on public.communes_meta for delete using (public.reeper_is_gerant());
grant delete on table public.communes_meta to anon, authenticated;

-- Réglages de commune (publics : catégories proposées aux habitants)
create policy "lire reglages" on public.commune_config for select using (true);
create policy "creer reglages" on public.commune_config for insert with check (public.reeper_is_gerant() or public.reeper_is_admin_of(commune));
create policy "modifier reglages" on public.commune_config for update using (public.reeper_is_gerant() or public.reeper_is_admin_of(commune)) with check (public.reeper_is_gerant() or public.reeper_is_admin_of(commune));
create policy "supprimer reglages" on public.commune_config for delete using (public.reeper_is_gerant());
grant delete on table public.commune_config to anon, authenticated;

-- Contrats : gérant, et lecture par la commune concernée
create policy "lire contrats" on public.contracts for select using (public.reeper_is_staff_of(commune));
create policy "creer contrats" on public.contracts for insert with check (public.reeper_is_gerant() or public.reeper_is_admin_of(commune));
create policy "modifier contrats" on public.contracts for update using (public.reeper_is_gerant() or public.reeper_is_admin_of(commune)) with check (public.reeper_is_gerant() or public.reeper_is_admin_of(commune));
create policy "supprimer contrats" on public.contracts for delete using (public.reeper_is_gerant());
grant delete on table public.contracts to anon, authenticated;

-- Carnet de contacts : la commune concernée (et le gérant)
create policy "lire contacts" on public.contacts for select using (public.reeper_is_staff_of(commune) or (coalesce(commune, '') = '' and public.reeper_is_gerant()));
create policy "creer contacts" on public.contacts for insert with check (public.reeper_is_staff_of(commune) or public.reeper_is_gerant());
create policy "modifier contacts" on public.contacts for update using (public.reeper_is_staff_of(commune) or public.reeper_is_gerant()) with check (true);
create policy "supprimer contacts" on public.contacts for delete using (public.reeper_is_staff_of(commune) or public.reeper_is_gerant());
grant delete on table public.contacts to anon, authenticated;

-- 6. Fonctions appelables depuis le site ---------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'reeper_token()', 'reeper_me_key()', 'reeper_me_type()', 'reeper_me_commune()', 'reeper_is_gerant()',
    'reeper_is_admin_of(text)', 'reeper_is_staff_of(text)', 'reeper_in_group(text)',
    'reeper_is_reporter_in_my_commune(text)', 'reeper_password_ok(text, text)', 'reeper_store_secret(text, text)',
    'reeper_username_taken(text, text)', 'reeper_commune_has_agents(text)', 'reeper_check_password(text, text)'
  ] loop
    execute 'revoke all on function public.' || f || ' from public';
    execute 'grant execute on function public.' || f || ' to anon, authenticated';
  end loop;
end $$;
-- L'ancienne vérification « nom + empreinte » n'est plus utile au site : elle est fermée.
revoke execute on function public.reeper_check_password(text, text) from anon, authenticated;
revoke execute on function public.reeper_password_ok(text, text) from anon, authenticated;
revoke execute on function public.reeper_store_secret(text, text) from anon, authenticated;
revoke all on function public.reeper_accounts_guard() from public, anon, authenticated;

revoke all on function public.reeper_login(text, text) from public;
revoke all on function public.reeper_logout() from public;
revoke all on function public.reeper_session() from public;
revoke all on function public.reeper_signup(jsonb) from public;
revoke all on function public.reeper_request_commune(text) from public;
grant execute on function public.reeper_request_commune(text) to anon, authenticated;
revoke all on function public.reeper_change_password(text, text, text) from public;
grant execute on function public.reeper_login(text, text) to anon, authenticated;
grant execute on function public.reeper_logout() to anon, authenticated;
grant execute on function public.reeper_session() to anon, authenticated;
grant execute on function public.reeper_signup(jsonb) to anon, authenticated;
grant execute on function public.reeper_change_password(text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';

-- Contrôle : nombre de règles d'accès par table.
select tablename, count(*) as regles from pg_policies where schemaname = 'public' group by tablename order by tablename;
