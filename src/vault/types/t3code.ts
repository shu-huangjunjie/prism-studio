export interface T3CodeProject {
  project_id: string;
  name: string;
  root_paths: string[];
}

export interface T3CodeCandidate {
  thread_id: string;
  title: string;
  preview: string;
  message_count: number;
  last_modified_time: string;
  project_path: string | null;
  provider: string | null;
  model: string | null;
  branch: string | null;
  is_imported: boolean;
  archived: boolean;
  exists_locally: boolean;
  has_updates?: boolean;
}

export interface T3CodeRecoveryReport {
  candidates: T3CodeCandidate[];
  total_scanned: number;
  t3_home: string;
  db_path: string | null;
  excluded_count: number;
  warnings: string[];
}

export interface T3CodeRecoveryResult {
  conversation_count: number;
  new_conversation_count: number;
  message_count: number;
  title_update_count: number;
  skipped_count: number;
  warnings: string[];
}
