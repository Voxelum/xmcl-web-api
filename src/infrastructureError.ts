export type InfrastructureErrorCode =
  | "allocation_conflict"
  | "capacity_unavailable"
  | "provider_rejected"
  | "provider_unavailable"
  | "provider_unknown"
  | "invalid_provider_response";

export class InfrastructureError extends Error {
  constructor(
    readonly code: InfrastructureErrorCode,
    readonly outcome: "definitive" | "unknown",
    readonly providerId?: string,
    readonly status?: number,
    readonly diagnostic?: "timeout" | "network",
  ) {
    super(code);
  }
}

export function normalizeInfrastructureError(
  error: unknown,
  providerId?: string,
): InfrastructureError {
  if (error instanceof InfrastructureError) return error;
  return new InfrastructureError(
    "provider_unknown",
    "unknown",
    providerId,
  );
}

export function infrastructureErrorDiagnostic(
  error: InfrastructureError,
): string {
  if (error.status) return `${error.code}:${error.status}`;
  if (error.diagnostic) return `${error.code}:${error.diagnostic}`;
  return error.code;
}
