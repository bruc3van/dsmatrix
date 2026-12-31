import type { Migration } from './migrations.ts'

export const MIGRATIONS_POST44: readonly Migration[] = [
  {
    id: 45,
    statements: [
      'ALTER TABLE tenants ADD COLUMN kb_auto_sync_max_file_bytes BIGINT',
      'ALTER TABLE kb_spaces ADD COLUMN auto_sync_max_file_bytes BIGINT',
      `CREATE TABLE IF NOT EXISTS kb_upload_sessions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        space_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        title TEXT,
        note TEXT,
        summary TEXT,
        tags_json TEXT,
        expected_version BIGINT,
        expected_revision BIGINT,
        batch_commit INTEGER NOT NULL DEFAULT 1,
        total_bytes BIGINT NOT NULL,
        part_size_bytes INTEGER NOT NULL,
        total_parts INTEGER NOT NULL,
        expected_sha256 TEXT,
        parts_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'uploading',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS kb_upload_sessions_tenant_exp ON kb_upload_sessions (tenant_id, expires_at)',
      'CREATE INDEX IF NOT EXISTS kb_upload_sessions_actor_status ON kb_upload_sessions (tenant_id, user_id, actor_type, status)',
    ],
  },
  {
    id: 46,
    statements: [
      `CREATE TABLE IF NOT EXISTS run_input_attachments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT,
        queue_item_id TEXT,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        created_at BIGINT NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS run_input_attachments_run ON run_input_attachments (tenant_id, run_id)',
      'CREATE INDEX IF NOT EXISTS run_input_attachments_queue ON run_input_attachments (tenant_id, queue_item_id)',
      'CREATE INDEX IF NOT EXISTS run_input_attachments_sha ON run_input_attachments (tenant_id, sha256)',
    ],
  },
  {
    id: 47,
    statements: [
      `CREATE TABLE IF NOT EXISTS workspace_volume_gc_state (
        tenant_id TEXT NOT NULL,
        volume_ref TEXT NOT NULL,
        workspace_id TEXT,
        user_id TEXT,
        state TEXT NOT NULL,
        reason TEXT,
        actor_id TEXT,
        first_seen_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, volume_ref))`,
      'CREATE INDEX IF NOT EXISTS workspace_volume_gc_state_tenant_state ON workspace_volume_gc_state (tenant_id, state, first_seen_at)',
      'ALTER TABLE scheduled_jobs ADD COLUMN schedule_version BIGINT NOT NULL DEFAULT 1',
      'ALTER TABLE kb_upload_sessions ADD COLUMN result_json TEXT',
      'ALTER TABLE task_runs ADD COLUMN queue_entered_at BIGINT',
      'ALTER TABLE task_runs ADD COLUMN archive_kb_space_id TEXT',
      'ALTER TABLE task_runs ADD COLUMN archive_kb_prefix TEXT',
      `UPDATE task_runs
       SET archive_kb_space_id = (SELECT j.archive_kb_space_id FROM scheduled_jobs j WHERE j.tenant_id = task_runs.tenant_id AND j.id = task_runs.job_id),
           archive_kb_prefix = (SELECT j.archive_kb_prefix FROM scheduled_jobs j WHERE j.tenant_id = task_runs.tenant_id AND j.id = task_runs.job_id)
       WHERE job_id IS NOT NULL
         AND archive_kb_space_id IS NULL
         AND (
           status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')
           OR EXISTS (
             SELECT 1 FROM task_run_post_actions pa
             WHERE pa.tenant_id = task_runs.tenant_id
               AND pa.run_id = task_runs.id
               AND pa.action_kind = 'kb_archive'
               AND pa.status = 'pending'
           )
         )`,
      `ALTER TABLE kb_document_search ADD COLUMN rel_path_lower TEXT NOT NULL DEFAULT ''`,
      `UPDATE kb_document_search
       SET rel_path_lower = COALESCE(
         (SELECT d.rel_path_lower FROM kb_documents d WHERE d.tenant_id = kb_document_search.tenant_id AND d.id = kb_document_search.document_id),
         LOWER(rel_path)
       )
       WHERE rel_path_lower = ''`,
      'CREATE INDEX IF NOT EXISTS kb_document_search_path_lower ON kb_document_search (tenant_id, space_id, rel_path_lower)',
      `ALTER TABLE kb_submissions ADD COLUMN rel_path_lower TEXT NOT NULL DEFAULT ''`,
      `UPDATE kb_submissions SET rel_path_lower = LOWER(rel_path) WHERE rel_path_lower = ''`,
      'CREATE INDEX IF NOT EXISTS kb_submissions_path_lower ON kb_submissions (tenant_id, space_id, rel_path_lower)',
      'ALTER TABLE run_input_attachments ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0',
      'CREATE INDEX IF NOT EXISTS run_input_attachments_run_order ON run_input_attachments (tenant_id, run_id, sort_order, created_at, id)',
    ],
    // Node's built-in SQLite lacks ICU, so SQL LOWER() skips non-ASCII characters (e.g. 'É'); normalize in JS.
    postApply: async (tx) => {
      if (tx.engine !== 'sqlite') return
      const submissions = await tx.all<{ tenant_id: string; id: string; rel_path: string; rel_path_lower: string }>(
        'SELECT tenant_id, id, rel_path, rel_path_lower FROM kb_submissions',
      )
      for (const row of submissions) {
        const normalizedLower = row.rel_path.normalize('NFC').toLowerCase()
        if (row.rel_path_lower !== normalizedLower) {
          await tx.run(
            'UPDATE kb_submissions SET rel_path_lower = $1 WHERE tenant_id = $2 AND id = $3',
            [normalizedLower, row.tenant_id, row.id],
          )
        }
      }
      const searchRows = await tx.all<{ tenant_id: string; document_id: string; rel_path: string; rel_path_lower: string }>(
        'SELECT tenant_id, document_id, rel_path, rel_path_lower FROM kb_document_search',
      )
      for (const row of searchRows) {
        const normalizedLower = row.rel_path.normalize('NFC').toLowerCase()
        if (row.rel_path_lower !== normalizedLower) {
          await tx.run(
            'UPDATE kb_document_search SET rel_path_lower = $1 WHERE tenant_id = $2 AND document_id = $3',
            [normalizedLower, row.tenant_id, row.document_id],
          )
        }
      }
    },
  },
]
