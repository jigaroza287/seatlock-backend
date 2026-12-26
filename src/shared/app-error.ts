export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'AppError';
  }

  static notFound(entity: string, message: string): AppError {
    return new AppError(404, `${entity.toUpperCase()}_NOT_FOUND`, message);
  }

  static conflict(entity: string, message: string): AppError {
    return new AppError(409, `${entity.toUpperCase()}_CONFLICT`, message);
  }

  // A transient failure: the same request can succeed if it is sent again.
  static unavailable(message: string, retryAfterSeconds = 1): AppError {
    return new AppError(503, 'SERVICE_UNAVAILABLE', message, undefined, retryAfterSeconds);
  }
}
