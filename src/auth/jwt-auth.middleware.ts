import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import {
  customFetch,
  jwtVerify,
  createRemoteJWKSet,
  importSPKI,
  type FetchImplementation,
  type JWTVerifyGetKey,
  type JWTPayload,
} from 'jose';
import { GatewayConfigService } from '../config/gateway-config.service';
import { RouteTableService } from '../routing/route-table.service';
import { RequestPath } from '../common/request-path';

export type UserClaims = JWTPayload & { sub: string; role: string; status: string };

export interface AuthenticatedRequest extends Request {
  userClaims?: UserClaims;
}

const INVALID_TOKEN_ERROR_CODES = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
]);

const JWKS_CACHE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const OFFLINE_RETRY_MS = 30 * 1000;
const CLOCK_TOLERANCE_SECONDS = 5;

/**
 * Identity exposes all JSON responses through the standard API envelope:
 * `{ statusCode, code, data }`. `jose` expects a raw JWKS document with a
 * top-level `keys` array, so normalize the response only inside the gateway's
 * JWKS fetcher and keep Identity's public contract unchanged.
 */
const fetchIdentityJwks: FetchImplementation = async (url, options) => {
  const response = await fetch(url, options);
  if (!response.ok) return response;

  const body: unknown = await response.json();
  const rawBody = body as { keys?: unknown; data?: { keys?: unknown } };
  const jwks = Array.isArray(rawBody.keys)
    ? rawBody
    : rawBody.data && Array.isArray(rawBody.data.keys)
      ? rawBody.data
      : undefined;

  if (!jwks) {
    throw new Error('Identity JWKS response does not contain a keys array');
  }

  return new Response(JSON.stringify(jwks), {
    status: response.status,
    headers: { 'content-type': 'application/json' },
  });
};

type VerifyOutcome =
  | { kind: 'valid'; claims: UserClaims }
  | { kind: 'invalid' }
  | { kind: 'unavailable' };

/**
 * Edge authentication. Rejects requests without a valid Bearer access token
 * (verified against the Identity Service JWKS) unless they match
 * `PUBLIC_RULES`; on public routes a valid token is still decoded. Backend
 * services verify the forwarded token again: this layer filters traffic, it
 * is not the final authority.
 */
@Injectable()
export class JwtAuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(JwtAuthMiddleware.name);
  private readonly remoteKey: JWTVerifyGetKey | undefined;
  private readonly localKey: JWTVerifyGetKey | undefined;
  private fallbackActive = false;
  private offlineUntil = 0;

  constructor(
    private readonly config: GatewayConfigService,
    private readonly routeTable: RouteTableService,
  ) {
    this.remoteKey = config.jwksUrl
      ? createRemoteJWKSet(new URL(config.jwksUrl), {
          cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
          [customFetch]: fetchIdentityJwks,
        })
      : undefined;
    const key = config.jwtPublicKey ? importSPKI(config.jwtPublicKey, 'RS256') : undefined;
    this.localKey = key ? () => key : undefined;
  }

  async use(request: AuthenticatedRequest, response: Response, next: NextFunction): Promise<void> {
    const isPublic = this.routeTable.isPublic(request.method, RequestPath.of(request));
    const authorization = request.header('authorization');
    const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;

    if (!token) {
      if (isPublic) {
        next();
        return;
      }
      response.status(401).json({ statusCode: 401, code: 'UNAUTHORIZED' });
      return;
    }

    const outcome = await this.verify(token);
    if (outcome.kind === 'valid') {
      request.userClaims = outcome.claims;
      next();
      return;
    }
    // A bad token on a public route is treated as anonymous; the service decides.
    if (isPublic) {
      next();
      return;
    }
    if (outcome.kind === 'invalid') {
      response.status(401).json({ statusCode: 401, code: 'UNAUTHORIZED' });
      return;
    }
    // Not 401: the client's token may be fine, so it must not log the user out.
    response.status(503).json({ statusCode: 503, code: 'AUTH_UNAVAILABLE' });
  }

  private async verify(token: string): Promise<VerifyOutcome> {
    if (!this.remoteKey && !this.localKey) return { kind: 'unavailable' };

    try {
      const payload = await this.verifyToken(token);
      const { sub, role, status } = payload as Partial<UserClaims>;
      if (!sub || typeof role !== 'string' || typeof status !== 'string') {
        return { kind: 'invalid' };
      }
      return { kind: 'valid', claims: payload as UserClaims };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code && INVALID_TOKEN_ERROR_CODES.has(code)) return { kind: 'invalid' };
      this.logger.error(`Cannot load JWKS from ${this.config.jwksUrl}: ${String(error)}`);
      return { kind: 'unavailable' };
    }
  }

  private async verifyToken(token: string): Promise<JWTPayload> {
    const options = {
      issuer: this.config.jwtIssuer,
      audience: this.config.jwtAudience,
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    };

    if (this.localKey && Date.now() < this.offlineUntil) {
      const { payload } = await jwtVerify(token, this.localKey, options);
      return payload;
    }

    try {
      const { payload } = await jwtVerify(token, this.remoteKey ?? this.localKey!, options);
      this.fallbackActive = false;
      this.offlineUntil = 0;
      return payload;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (!this.remoteKey || !this.localKey || (code && INVALID_TOKEN_ERROR_CODES.has(code))) {
        throw error;
      }
      if (!this.fallbackActive) {
        this.logger.warn('JWKS unavailable; verifying with JWT_PUBLIC_KEY');
        this.fallbackActive = true;
      }
      this.offlineUntil = Date.now() + OFFLINE_RETRY_MS;
      const { payload } = await jwtVerify(token, this.localKey, options);
      return payload;
    }
  }
}
