-- ============================================================
-- DETECTIVES DIGITALES | Supabase inicial seguro
-- Crea tablas nuevas con prefijo dd_. No borra la tabla antigua
-- "Resultados" ni modifica datos existentes.
-- Ejecutar completo en Supabase > SQL Editor > New query.
-- ============================================================

create extension if not exists pgcrypto;

-- Perfiles y roles. Toda identidad nueva nace como estudiante.
create table if not exists public.dd_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default 'Detective',
  role text not null default 'student' check (role in ('student','instructor')),
  created_at timestamptz not null default now()
);

-- Estado no evaluativo del estudiante: borradores, posición y tema.
create table if not exists public.dd_student_state (
  user_id uuid primary key references public.dd_profiles(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  current_mission integer not null default 0 check (current_mission between 0 and 10),
  current_question integer not null default 0 check (current_question between 0 and 9),
  theme_index integer not null default 0 check (theme_index between 0 and 5),
  updated_at timestamptz not null default now()
);

-- Respuestas abiertas. Una fila por pregunta y estudiante.
create table if not exists public.dd_responses (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.dd_profiles(id) on delete cascade,
  mission_index integer not null check (mission_index between 0 and 10),
  question_index integer not null check (question_index between 0 and 9),
  answer text not null check (char_length(trim(answer)) between 1 and 12000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, mission_index, question_index)
);
create index if not exists dd_responses_student_idx on public.dd_responses(student_id);

-- Evaluaciones: solo instructor puede insertar o cambiar puntuaciones.
create table if not exists public.dd_evaluations (
  id uuid primary key default gen_random_uuid(),
  response_id uuid not null unique references public.dd_responses(id) on delete cascade,
  score numeric(4,2) not null check (score >= 0 and score <= 10),
  feedback text not null default '',
  source text not null default 'manual' check (source in ('manual','heuristic','ai')),
  flag boolean not null default false,
  approved boolean not null default false,
  evaluator_id uuid references public.dd_profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Finalización validada en servidor, no editable directamente por estudiantes.
create table if not exists public.dd_mission_completions (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.dd_profiles(id) on delete cascade,
  mission_index integer not null check (mission_index between 0 and 10),
  completed_at timestamptz not null default now(),
  unique(student_id, mission_index)
);

-- Consultas privadas de estudiantes al instructor.
create table if not exists public.dd_messages (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.dd_profiles(id) on delete cascade,
  category text not null check (category in ('question','hint','technical')),
  mission_index integer not null check (mission_index between 0 and 10),
  question_index integer check (question_index between 0 and 9),
  body text not null check (char_length(trim(body)) between 1 and 2000),
  status text not null default 'pending' check (status in ('pending','answered','closed')),
  created_at timestamptz not null default now()
);
create index if not exists dd_messages_student_idx on public.dd_messages(student_id, created_at desc);

create table if not exists public.dd_message_replies (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.dd_messages(id) on delete cascade,
  instructor_id uuid not null references public.dd_profiles(id),
  body text not null check (char_length(trim(body)) between 1 and 2000),
  created_at timestamptz not null default now()
);

-- Video por misión. El alumnado solo ve recursos publicados.
create table if not exists public.dd_mission_videos (
  mission_index integer primary key check (mission_index between 0 and 10),
  video_url text not null default '',
  published boolean not null default true,
  updated_by uuid references public.dd_profiles(id),
  updated_at timestamptz not null default now()
);

-- Certificados emitidos por el instructor.
create table if not exists public.dd_certificates (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null unique references public.dd_profiles(id) on delete cascade,
  certificate_code text not null unique default upper(encode(gen_random_bytes(6), 'hex')),
  issued_by uuid not null references public.dd_profiles(id),
  issued_at timestamptz not null default now()
);

-- Helpers seguros. search_path vacío y nombres de objetos cualificados.
create or replace function public.dd_is_instructor()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.dd_profiles p
    where p.id = (select auth.uid()) and p.role = 'instructor'
  );
$$;
revoke all on function public.dd_is_instructor() from public;
grant execute on function public.dd_is_instructor() to authenticated;

-- Trigger de Auth: crea perfil + estado cuando nace usuario anónimo o permanente.
create or replace function public.dd_handle_new_auth_user()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.dd_profiles(id, display_name, role)
  values (
    new.id,
    coalesce(nullif(trim(new.raw_user_meta_data->>'display_name'), ''), 'Detective'),
    'student'
  ) on conflict (id) do nothing;

  insert into public.dd_student_state(user_id)
  values (new.id) on conflict (user_id) do nothing;
  return new;
end;
$$;
revoke all on function public.dd_handle_new_auth_user() from public;
drop trigger if exists dd_auth_user_created on auth.users;
create trigger dd_auth_user_created after insert on auth.users
for each row execute procedure public.dd_handle_new_auth_user();

-- updated_at para respuestas y estado.
create or replace function public.dd_set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end; $$;
drop trigger if exists dd_responses_updated_at on public.dd_responses;
create trigger dd_responses_updated_at before update on public.dd_responses
for each row execute procedure public.dd_set_updated_at();
drop trigger if exists dd_state_updated_at on public.dd_student_state;
create trigger dd_state_updated_at before update on public.dd_student_state
for each row execute procedure public.dd_set_updated_at();
drop trigger if exists dd_evaluations_updated_at on public.dd_evaluations;
create trigger dd_evaluations_updated_at before update on public.dd_evaluations
for each row execute procedure public.dd_set_updated_at();

-- RPC: la base de datos verifica que existen 10 respuestas antes de completar la misión.
create or replace function public.dd_complete_mission(p_mission_index integer)
returns jsonb language plpgsql security definer
set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_count integer;
begin
  if v_uid is null then raise exception 'Debes iniciar sesión.'; end if;
  if coalesce((select (auth.jwt()->>'is_anonymous')::boolean), false) is not true then
    raise exception 'Esta acción está reservada a estudiantes.';
  end if;
  if p_mission_index < 0 or p_mission_index > 10 then raise exception 'Misión inválida.'; end if;
  if p_mission_index > 0 and not exists (
    select 1 from public.dd_mission_completions c
    where c.student_id = v_uid and c.mission_index = p_mission_index - 1
  ) then raise exception 'Primero completa la misión anterior.'; end if;
  select count(*) into v_count from public.dd_responses r
    where r.student_id = v_uid and r.mission_index = p_mission_index
      and length(trim(r.answer)) > 0;
  if v_count <> 10 then raise exception 'Debes guardar las diez respuestas de la misión.'; end if;
  insert into public.dd_mission_completions(student_id, mission_index)
  values(v_uid, p_mission_index) on conflict(student_id, mission_index) do nothing;
  return jsonb_build_object('ok', true, 'mission_index', p_mission_index);
end;
$$;
revoke all on function public.dd_complete_mission(integer) from public;
grant execute on function public.dd_complete_mission(integer) to authenticated;

-- RLS para todas las tablas de la aplicación.
alter table public.dd_profiles enable row level security;
alter table public.dd_student_state enable row level security;
alter table public.dd_responses enable row level security;
alter table public.dd_evaluations enable row level security;
alter table public.dd_mission_completions enable row level security;
alter table public.dd_messages enable row level security;
alter table public.dd_message_replies enable row level security;
alter table public.dd_mission_videos enable row level security;
alter table public.dd_certificates enable row level security;

-- Perfiles: cada quien lee el suyo; instructor lee todos. Rol no modificable desde cliente.
drop policy if exists dd_profiles_read on public.dd_profiles;
create policy dd_profiles_read on public.dd_profiles for select to authenticated
using (id = (select auth.uid()) or (select public.dd_is_instructor()));
drop policy if exists dd_profiles_update_own_name on public.dd_profiles;
create policy dd_profiles_update_own_name on public.dd_profiles for update to authenticated
using (id = (select auth.uid()) and role = 'student')
with check (id = (select auth.uid()) and role = 'student');
revoke update on public.dd_profiles from authenticated;
grant update(display_name) on public.dd_profiles to authenticated;
grant select on public.dd_profiles to authenticated;

-- Estado: estudiante administra solo su propio progreso no evaluativo.
drop policy if exists dd_state_read on public.dd_student_state;
create policy dd_state_read on public.dd_student_state for select to authenticated
using (user_id = (select auth.uid()) or (select public.dd_is_instructor()));
drop policy if exists dd_state_insert_own on public.dd_student_state;
create policy dd_state_insert_own on public.dd_student_state for insert to authenticated
with check (user_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)));
drop policy if exists dd_state_update_own on public.dd_student_state;
create policy dd_state_update_own on public.dd_student_state for update to authenticated
using (user_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)))
with check (user_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)));
grant select, insert, update on public.dd_student_state to authenticated;

-- Respuestas: estudiantes escriben/leen solo las suyas; instructor puede leer todas.
drop policy if exists dd_responses_read on public.dd_responses;
create policy dd_responses_read on public.dd_responses for select to authenticated
using (student_id = (select auth.uid()) or (select public.dd_is_instructor()));
drop policy if exists dd_responses_insert_own on public.dd_responses;
create policy dd_responses_insert_own on public.dd_responses for insert to authenticated
with check (student_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)));
drop policy if exists dd_responses_update_own on public.dd_responses;
create policy dd_responses_update_own on public.dd_responses for update to authenticated
using (student_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)))
with check (student_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)));
grant select, insert, update on public.dd_responses to authenticated;

-- Evaluaciones: solo instructor las administra; estudiante ve solo calificaciones aprobadas propias.
drop policy if exists dd_evaluations_read on public.dd_evaluations;
create policy dd_evaluations_read on public.dd_evaluations for select to authenticated
using ((select public.dd_is_instructor()) or (approved = true and exists (
  select 1 from public.dd_responses r where r.id = response_id and r.student_id = (select auth.uid())
)));
drop policy if exists dd_evaluations_manage on public.dd_evaluations;
create policy dd_evaluations_manage on public.dd_evaluations for all to authenticated
using ((select public.dd_is_instructor()))
with check ((select public.dd_is_instructor()) and evaluator_id = (select auth.uid()));
grant select, insert, update, delete on public.dd_evaluations to authenticated;

-- Finalizaciones: lectura propia o de instructor; inserción únicamente mediante RPC.
drop policy if exists dd_completions_read on public.dd_mission_completions;
create policy dd_completions_read on public.dd_mission_completions for select to authenticated
using (student_id = (select auth.uid()) or (select public.dd_is_instructor()));
grant select on public.dd_mission_completions to authenticated;

-- Consultas: privado para su autor y el instructor.
drop policy if exists dd_messages_read on public.dd_messages;
create policy dd_messages_read on public.dd_messages for select to authenticated
using (student_id = (select auth.uid()) or (select public.dd_is_instructor()));
drop policy if exists dd_messages_insert_own on public.dd_messages;
create policy dd_messages_insert_own on public.dd_messages for insert to authenticated
with check (student_id = (select auth.uid()) and (select coalesce((auth.jwt()->>'is_anonymous')::boolean,false)));
drop policy if exists dd_messages_update_instructor on public.dd_messages;
create policy dd_messages_update_instructor on public.dd_messages for update to authenticated
using ((select public.dd_is_instructor())) with check ((select public.dd_is_instructor()));
grant select, insert, update on public.dd_messages to authenticated;

-- Respuestas privadas del instructor.
drop policy if exists dd_replies_read on public.dd_message_replies;
create policy dd_replies_read on public.dd_message_replies for select to authenticated
using ((select public.dd_is_instructor()) or exists (
  select 1 from public.dd_messages m where m.id = message_id and m.student_id = (select auth.uid())
));
drop policy if exists dd_replies_insert_instructor on public.dd_message_replies;
create policy dd_replies_insert_instructor on public.dd_message_replies for insert to authenticated
with check ((select public.dd_is_instructor()) and instructor_id = (select auth.uid()));
grant select, insert on public.dd_message_replies to authenticated;

-- Videos por misión: estudiantes solo ven publicados; instructor administra.
drop policy if exists dd_videos_read on public.dd_mission_videos;
create policy dd_videos_read on public.dd_mission_videos for select to authenticated
using (published = true or (select public.dd_is_instructor()));
drop policy if exists dd_videos_manage on public.dd_mission_videos;
create policy dd_videos_manage on public.dd_mission_videos for all to authenticated
using ((select public.dd_is_instructor()))
with check ((select public.dd_is_instructor()) and updated_by = (select auth.uid()));
grant select, insert, update, delete on public.dd_mission_videos to authenticated;

-- Certificados: consulta del propio estudiante o instructor; emisión docente.
drop policy if exists dd_certificates_read on public.dd_certificates;
create policy dd_certificates_read on public.dd_certificates for select to authenticated
using (student_id = (select auth.uid()) or (select public.dd_is_instructor()));
drop policy if exists dd_certificates_issue on public.dd_certificates;
create policy dd_certificates_issue on public.dd_certificates for insert to authenticated
with check ((select public.dd_is_instructor()) and issued_by = (select auth.uid()));
grant select, insert on public.dd_certificates to authenticated;

-- Nota: los usuarios creados en Auth nacen como student. El administrador
-- debe promover manualmente SOLO la cuenta docente desde SQL Editor.
select 'dd_schema_ready' as status, count(*) as perfiles from public.dd_profiles;
