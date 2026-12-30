import type { BaseRecord } from "@svadmin/core";

export interface EdgeFunction extends BaseRecord {
  id: string;
  slug: string;
  name: string;
  status: string;
  version: number;
  activation_id: string;
  verify_jwt: boolean;
  created_at: string;
  updated_at: string;
}

export interface EdgeFunctionVersion {
  version: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  bundle_path: string | null;
  source_path: string | null;
  source_dir_path: string | null;
  has_bundle: boolean;
  has_source: boolean;
  has_source_dir: boolean;
}

export interface EdgeFunctionVersionDetail extends EdgeFunctionVersion {
  bundle_code: string | null;
  source_code: string | null;
}

export interface VerifyJwtRequest {
  slug: string;
  verifyJwt: boolean;
}

export interface FunctionTaskLogEntry {
  timestamp: string;
  stream: "stdout" | "stderr";
  level: string;
  message: string;
}

export interface FunctionTaskDetailSnapshot {
  id: string;
  status: string;
  error?: string | null;
  latest_logs?: FunctionTaskLogEntry[];
  attempts?: Array<{
    attempt_no: number;
    status: string;
    started_at: string;
    completed_at?: string | null;
    duration_ms?: number | null;
    error?: string | null;
    response_status?: number | null;
    logs?: FunctionTaskLogEntry[] | null;
  }>;
}
