// Selected from ZCode a4b4445141eb7d3b3e99eada9292775383bfc44e (Apache-2.0).
// The first zpi baseline uses the final DDL produced by the reference, including SQLite's
// original column order after ALTER TABLE. These are zpi migrations with their own checksums.
export interface SqliteMigration {
  id: string;
  appVersion: string;
  sql: string;
  touchedTables: readonly string[];
}

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    id: "0001_zpi_sessions",
    appVersion: "0.4.0",
    touchedTables: ["session", "message", "part", "session_entry", "local_setting", "session_input"],
    sql: `
CREATE TABLE session (
        id text primary key,
        project_id text not null,
        workspace_id text,
        parent_id text,
        slug text not null,
        directory text not null,
        path text,
        title text not null,
        version text not null,
        share_url text,
        summary_additions integer,
        summary_deletions integer,
        summary_files integer,
        summary_diffs text,
        revert text,
        permission text,
        time_created integer not null,
        time_updated integer not null,
        time_compacting integer,
        time_archived integer
      , task_type text not null default 'interactive', title_source text not null default 'first_input'
        check(title_source in ('default', 'first_input', 'generated', 'custom')), title_message_id text, time_title_updated integer, trace_id text, time_deleted integer, last_outcome text);

CREATE TABLE message (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      , sequence integer);

CREATE TABLE part (
        id text primary key,
        message_id text not null references message(id) on delete cascade,
        session_id text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      , sequence integer);

CREATE TABLE session_entry (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        type text not null,
        time_created integer not null,
        time_updated integer not null,
        data text not null
      );

CREATE TABLE local_setting (
        scope text not null,
        scope_id text not null,
        namespace text not null,
        key text not null,
        value text not null,
        schema_version integer not null,
        time_created integer not null,
        time_updated integer not null,
        primary key(scope, scope_id, namespace, key)
      );

CREATE TABLE session_input (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        kind text not null,
        delivery text not null check(delivery in ('startNow', 'guide', 'queue')),
        payload text not null,
        admitted_sequence integer not null,
        promoted_sequence integer,
        promoted_message_id text,
        status text not null check(status in ('admitted', 'promoted', 'cancelled', 'discarded', 'failed')),
        status_reason text,
        time_created integer not null,
        time_updated integer not null
      );

CREATE INDEX session_parent_idx on session(parent_id);

CREATE INDEX message_session_sequence_idx
        on message(session_id, sequence, time_created, id);

CREATE INDEX part_message_sequence_idx
        on part(message_id, sequence, time_created, id);

CREATE INDEX part_session_idx on part(session_id);

CREATE INDEX session_entry_session_idx on session_entry(session_id);

CREATE INDEX session_entry_session_type_idx on session_entry(session_id, type);

CREATE INDEX session_input_session_admitted_idx
        on session_input(session_id, admitted_sequence);

CREATE INDEX session_input_session_status_idx
        on session_input(session_id, status);
`,
  },
  {
    id: "0002_zpi_sequence_guards",
    appVersion: "0.4.0",
    touchedTables: ["message", "part"],
    // Backfill only NULL rows after the largest existing sequence, then guard older writers.
    // This SQL is the reference store's 0015_message_part_sequence_backfill_and_guard.
    sql: `
      with session_max as (
        select session_id, coalesce(max(sequence), -1) as max_sequence
        from message
        group by session_id
      ),
      ordered_null_message as (
        select
          m.id as id,
          sm.max_sequence + row_number() over (
            partition by m.session_id
            order by m.time_created, m.rowid
          ) as stable_sequence
        from message m
        join session_max sm on sm.session_id = m.session_id
        where m.sequence is null
      )
      update message
      set sequence = (
        select stable_sequence
        from ordered_null_message
        where ordered_null_message.id = message.id
      )
      where sequence is null;

      with message_max as (
        select message_id, coalesce(max(sequence), -1) as max_sequence
        from part
        group by message_id
      ),
      ordered_null_part as (
        select
          p.id as id,
          mm.max_sequence + row_number() over (
            partition by p.message_id
            order by p.time_created, p.rowid
          ) as stable_sequence
        from part p
        join message_max mm on mm.message_id = p.message_id
        where p.sequence is null
      )
      update part
      set sequence = (
        select stable_sequence
        from ordered_null_part
        where ordered_null_part.id = part.id
      )
      where sequence is null;

      create trigger if not exists message_sequence_autofill
      after insert on message
      when new.sequence is null
      begin
        update message
        set sequence = (
          select coalesce(max(sequence), -1) + 1
          from message
          where session_id = new.session_id
        )
        where id = new.id;
      end;

      create trigger if not exists part_sequence_autofill
      after insert on part
      when new.sequence is null
      begin
        update part
        set sequence = (
          select coalesce(max(sequence), -1) + 1
          from part
          where message_id = new.message_id
        )
        where id = new.id;
      end;
    `,
  },
];
