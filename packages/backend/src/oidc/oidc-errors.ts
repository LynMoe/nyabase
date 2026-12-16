import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';

export class OidcProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly errorDescription: string,
    readonly wwwAuthenticate?: string,
  ) {
    super(`${error}: ${errorDescription}`);
    this.name = 'OidcProtocolError';
  }
}

/**
 * Formats OIDC / OAuth 2.0 protocol errors strictly per RFC 6749 §5.2 and
 * RFC 6750 §3, with `Cache-Control: no-store` and `Pragma: no-cache`.
 */
@Catch(OidcProtocolError)
export class OidcProtocolExceptionFilter implements ExceptionFilter {
  catch(exception: OidcProtocolError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<{
      setHeader(name: string, value: string): void;
      status(code: number): { json(body: unknown): void };
    }>();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Pragma', 'no-cache');
    if (exception.wwwAuthenticate) {
      response.setHeader('WWW-Authenticate', exception.wwwAuthenticate);
    }
    response.status(exception.status).json({
      error: exception.error,
      error_description: exception.errorDescription,
    });
  }
}

/**
 * Append OAuth 2.0 authorization response parameters to a validated redirect_uri,
 * preserving any existing query parameters on the redirect_uri (RFC 6749 §3.1.2).
 */
export function buildOidcRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  return url.toString();
}
