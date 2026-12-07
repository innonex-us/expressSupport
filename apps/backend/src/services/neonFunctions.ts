import { functionBaseUrl } from "@neon/env";
import { env } from "../config/env.js";

/**
 * Invokes deployed Neon Functions on the active branch.
 */
export class NeonFunctionsService {
  isConfigured(): boolean {
    return Boolean(env.NEON_BRANCH_ID && env.NEON_FUNCTION_HOST_SUFFIX);
  }

  getFunctionUrl(slug: string, path = "/"): string {
    if (!this.isConfigured()) {
      throw new Error(
        "Neon Functions are not configured (NEON_BRANCH_ID / NEON_FUNCTION_HOST_SUFFIX missing).",
      );
    }
    const base = functionBaseUrl(slug);
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    return `${base}${normalizedPath === "/" ? "/" : normalizedPath}`;
  }

  async invoke(
    slug: string,
    path = "/",
    init?: RequestInit,
  ): Promise<{ url: string; status: number; body: string }> {
    const url = this.getFunctionUrl(slug, path);
    const res = await fetch(url, init);
    const body = await res.text();
    return { url, status: res.status, body };
  }
}
