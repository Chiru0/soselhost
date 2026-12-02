// Common types used across the platform

export type UUID = string & { readonly __brand: unique symbol };
export const UUID = {
  generate: (): UUID => crypto.randomUUID() as UUID,
  validate: (id: string): id is UUID => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
};

export type Timestamp = string & { readonly __brand: unique symbol }; // ISO 8601

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  requestId: UUID;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface HealthCheck {
  status: 'healthy' | 'degraded' | 'unhealthy';
  timestamp: Timestamp;
  version: string;
  checks: Record<string, { status: 'pass' | 'fail' | 'warn'; message?: string }>;
}