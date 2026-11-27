begin;

create schema film_lister;
revoke all on schema film_lister from public, anon, authenticated;

create table film_lister.lists (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100),
  owner_name text not null,
  created_at timestamptz not null default now()
);

create table film_lister.films (
  title_key text primary key,
  title text not null check (char_length(title) between 1 and 200),
  status text not null default 'queued' check (status in ('queued', 'started', 'watched'))
);

create table film_lister.entries (
  list_id uuid not null references film_lister.lists(id),
  title_key text not null references film_lister.films(title_key),
  added_by uuid not null,
  added_by_name text not null,
  added_at timestamptz not null default now(),
  primary key (list_id, title_key)
);

create function public.film_lister_snapshot() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object('id', l.id, 'name', l.name, 'owner', l.owner_name,
      'films', coalesce((
        select jsonb_agg(jsonb_build_object(
          'key', f.title_key, 'title', f.title, 'status', f.status, 'author', e.added_by_name
        ) order by e.added_at, f.title_key)
        from film_lister.entries e join film_lister.films f using (title_key)
        where e.list_id = l.id
      ), '[]'::jsonb))
    order by l.created_at, l.id), '[]'::jsonb)
  from film_lister.lists l
  where auth.uid() is not null;
$$;

create function public.film_lister_change(action text, list_id uuid, value text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  actor_name text;
  clean_value text := btrim(regexp_replace(normalize(coalesce(value, ''), NFC), '[[:space:]]+', ' ', 'g'));
  film_key text;
  result text;
begin
  if actor is null then
    raise exception 'Войдите в аккаунт.';
  end if;

  actor_name := coalesce(
    nullif(left(btrim(auth.jwt() -> 'user_metadata' ->> 'display_name'), 50), ''),
    split_part(auth.jwt() ->> 'email', '@', 1),
    actor::text
  );

  if action = 'create' then
    if char_length(clean_value) not between 1 and 100 then
      raise exception 'Введите название списка длиной до 100 символов.';
    end if;
    insert into film_lister.lists (name, owner_name)
    values (clean_value, actor_name) returning id::text into result;
    return result;
  end if;

  -- Serialize changes within a list. Film row locks also cover overlapping lists.
  perform 1 from film_lister.lists l where l.id = film_lister_change.list_id for update;
  if not found then
    raise exception 'Список не найден.';
  end if;

  case action
    when 'add' then
      if char_length(clean_value) not between 1 and 200 then
        raise exception 'Введите название фильма длиной до 200 символов.';
      end if;
      film_key := lower(clean_value);
      insert into film_lister.films (title_key, title)
      values (film_key, clean_value) on conflict do nothing;
      insert into film_lister.entries (list_id, title_key, added_by, added_by_name)
      values (film_lister_change.list_id, film_key, actor, actor_name) on conflict do nothing;
      if not found then
        raise exception 'Этот фильм уже есть в списке.';
      end if;
    when 'draw' then
      select f.title_key into film_key
      from film_lister.entries e join film_lister.films f using (title_key)
      where e.list_id = film_lister_change.list_id and f.status = 'queued'
      order by random() limit 1 for update of f;
      if film_key is not null then
        update film_lister.films set status = 'started'
        where title_key = film_key returning title into result;
      end if;
    when 'queued', 'started', 'watched', 'watch' then
      update film_lister.films f set status = case when action = 'watch' then 'watched' else action end
      where f.title_key = value and exists (
        select 1 from film_lister.entries e
        where e.list_id = film_lister_change.list_id and e.title_key = f.title_key
      );
      if not found then
        raise exception 'Фильм не найден в этом списке.';
      end if;
    when 'remove' then
      delete from film_lister.entries e using film_lister.films f
      where e.list_id = film_lister_change.list_id and e.title_key = value and f.title_key = e.title_key
      returning f.title into result;
    else
      raise exception 'Неизвестное действие.';
  end case;
  return result;
end;
$$;

revoke all on function public.film_lister_snapshot() from public, anon, authenticated;
revoke all on function public.film_lister_change(text, uuid, text) from public, anon, authenticated;
grant execute on function public.film_lister_snapshot() to authenticated;
grant execute on function public.film_lister_change(text, uuid, text) to authenticated;

commit;
