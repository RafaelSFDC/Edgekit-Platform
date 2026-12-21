export interface PlatformStats {
  totalUsers: number;
  totalTables: number;
  totalFiles: number;
  plan: {
    name?: string;
    tier?: string;
    features?: {
      d1Database?: { enabled: boolean; tier: string; details: string };
      r2Storage?: { enabled: boolean; tier: string; details: string };
      realtimeDurableObjects?: { enabled: boolean; tier: string; details: string };
      dynamicWorkers?: { enabled: boolean; upgradeNotice?: string; details?: string };
    };
  };
}

export interface D1TableInfo {
  name: string;
  type?: string;
  rowCount?: number;
}

export interface SqlQueryResult {
  success: boolean;
  rowCount?: number;
  rows?: any[];
  error?: {
    message: string;
    code?: string;
  };
}

/** Linha de _ek_storage_objects como a Storage API devolve em /list. */
export interface StorageFile {
  id: string;
  bucket: string;
  key: string;
  name: string;
  size: number;
  mimeType: string;
  userId?: string | null;
  isPublic: boolean;
  metadata?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt?: string;
}

export interface SetupStatusResponse {
  isSetupComplete: boolean;
  appName?: string;
}

export interface ApiKeyMetadata {
  id: string;
  name: string;
  keyPrefix: string;
  type: 'anon' | 'service_role' | string;
  role?: string;
  createdAt?: string;
}

export interface TablePolicy {
  tableName: string;
  rlsEnabled?: boolean;
  selectRule?: 'public' | 'authenticated' | 'owner' | 'org_member' | 'service_only' | 'disabled' | 'custom_sql';
  insertRule?: 'public' | 'authenticated' | 'owner' | 'org_member' | 'service_only' | 'disabled' | 'custom_sql';
  updateRule?: 'public' | 'authenticated' | 'owner' | 'org_member' | 'service_only' | 'disabled' | 'custom_sql';
  deleteRule?: 'public' | 'authenticated' | 'owner' | 'org_member' | 'service_only' | 'disabled' | 'custom_sql';
  ownerColumn?: string;
  readLevel?: string;
  writeLevel?: string;
  customRule?: string;
}

export interface SecuritySettings {
  allowedOrigins: string[];
  allowedIps: string[];
  blockExternalLocalhost: boolean;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  entity: string;
  entityId: string | null;
  actorType: string;
  actorId: string | null;
  details: unknown;
  ipAddress: string | null;
  createdAt: string;
}

export interface AuditLogPage {
  logs: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface RealtimeMessage {
  id: string;
  channel: string;
  event: string;
  payload: any;
  timestamp: number;
}

export interface WebhookInfo {
  id: string;
  name: string;
  url: string;
  events: string;
  /** A API nunca devolve o segredo; apenas indica se está configurado. */
  secretConfigured?: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

