import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { env } from "../config/env.js";

export interface NeonAuthUser {
  sub: string;
  email?: string;
  name?: string;
  payload: JWTPayload;
}

/**
 * Verifies Neon Auth (Managed Better Auth) JWTs against the branch JWKS endpoint.
 */
export class NeonAuthService {
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private issuer: string | null = null;

  constructor() {
    if (env.NEON_AUTH_JWKS_URL && env.NEON_AUTH_BASE_URL) {
      this.jwks = createRemoteJWKSet(new URL(env.NEON_AUTH_JWKS_URL));
      this.issuer = new URL(env.NEON_AUTH_BASE_URL).origin;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.jwks && this.issuer);
  }

  getConfig(): {
    configured: boolean;
    baseUrl: string | null;
    jwksUrl: string | null;
    issuer: string | null;
  } {
    return {
      configured: this.isConfigured(),
      baseUrl: env.NEON_AUTH_BASE_URL || null,
      jwksUrl: env.NEON_AUTH_JWKS_URL || null,
      issuer: this.issuer,
    };
  }

  async verifyToken(token: string): Promise<NeonAuthUser> {
    if (!this.jwks || !this.issuer) {
      throw new Error(
        "Neon Auth is not configured (NEON_AUTH_BASE_URL / NEON_AUTH_JWKS_URL missing).",
      );
    }
    const { payload } = await jwtVerify(token, this.jwks, {
      issuer: this.issuer,
    });
    return {
      sub: String(payload.sub ?? ""),
      email: typeof payload.email === "string" ? payload.email : undefined,
      name: typeof payload.name === "string" ? payload.name : undefined,
      payload,
    };
  }
}
