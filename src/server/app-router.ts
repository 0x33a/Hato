import { AppApiError, appError } from "./app-http-utils.js";
import type { VerifiedSession } from "./app-session-store.js";

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type AppAuthMode = "none" | "bearer" | "media";

export interface AppRouteDef<TCtx> {
  method: HttpMethod;
  pattern: string;
  auth?: AppAuthMode;
  handler: (
    ctx: TCtx,
    params: Record<string, string>,
    session: VerifiedSession | null,
  ) => Response | Promise<Response>;
}

export interface AppAuthResolvers {
  bearer: (req: Request) => VerifiedSession | null;
  media?: (req: Request) => VerifiedSession | null;
}

/**
 * Segment-based route pattern matcher supporting `:param` placeholders.
 * Throws `AppApiError(400)` if a parameter segment contains malformed percent-encoding or decodes to empty.
 */
export function matchRoutePattern(pattern: string, pathname: string): Record<string, string> | null {
  const patParts = pattern.split("/");
  const pathParts = pathname.split("/");
  if (patParts.length !== pathParts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patParts.length; i += 1) {
    const expected = patParts[i]!;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(actual);
      } catch {
        throw new AppApiError(400, "INVALID_ARGUMENT", "Malformed URL encoding");
      }
      if (!decoded) {
        throw new AppApiError(400, "INVALID_ARGUMENT", "Invalid empty path parameter");
      }
      params[expected.slice(1)] = decoded;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

/**
 * Dispatch an HTTP request against a declarative route table, enforcing route-level authentication.
 * Returns `null` when no route matches.
 */
export async function dispatchAppRoutes<TCtx>(
  routes: ReadonlyArray<AppRouteDef<TCtx>>,
  ctx: TCtx,
  req: Request,
  pathname: string,
  authResolvers: AppAuthResolvers,
  cors: Record<string, string>,
): Promise<Response | null> {
  const method = req.method.toUpperCase();
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchRoutePattern(route.pattern, pathname);
    if (!params) continue;

    const authMode = route.auth ?? "bearer";
    let session: VerifiedSession | null = null;
    if (authMode === "bearer") {
      session = authResolvers.bearer(req);
      if (!session) {
        return appError("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
      }
    } else if (authMode === "media") {
      const resolver = authResolvers.media ?? authResolvers.bearer;
      session = resolver(req);
      if (!session) {
        return appError("UNAUTHORIZED", "Invalid or expired session token", 401, cors);
      }
    }
    return await route.handler(ctx, params, session);
  }
  return null;
}
