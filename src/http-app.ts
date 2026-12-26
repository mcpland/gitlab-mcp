import { createHash, randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthMetadata,
  OAuthProtectedResourceMetadata
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Express, Request } from "express";
import express from "express";

import { runWithSessionAuth, type SessionAuth } from "./lib/auth-context.js";
import {
  decryptDownloadToken,
  downloadTokenResourceMatches,
  type DownloadTokenResource
} from "./lib/download-token.js";
import {
  encodeGitLabPathSegment,
  encodeGitLabProjectId,
  encodeGitLabSlashPath,
  isGitLabProjectIdentityAllowed
} from "./lib/gitlab-path.js";
import { FixedWindowRateLimiter } from "./lib/fixed-window-rate-limiter.js";
import { buildGitLabApiUrlPolicy } from "./lib/gitlab-api-url-policy.js";
import { GitLabAuthValidator } from "./lib/gitlab-auth-validator.js";
import { hasReachedSessionCapacity } from "./lib/session-capacity.js";
import {
  buildHttpRequestPolicy,
  isRequestHostAllowed,
  isRequestOriginAllowed
} from "./lib/http-request-policy.js";
import {
  createGitLabMcpOAuthProvider,
  type GitLabMcpOAuthProvider
} from "./lib/mcp-oauth-provider.js";
import { verifyMcpHttpBearerToken } from "./lib/mcp-http-bearer-auth.js";
import { classifyHttpRoute, MetricsRegistry } from "./lib/metrics.js";
import { resolveOauthScopes } from "./lib/oauth-scopes.js";
import { normalizeClientIpForRateLimit } from "./lib/proxy-client-ip.js";
import { fetchDownloadWithSafeRedirects } from "./lib/safe-redirect-fetch.js";
import { createMcpServer } from "./server/build-server.js";
import type { GitLabAuthHeader } from "./types/auth.js";
import type { AppContext } from "./types/context.js";

/* ------------------------------------------------------------------ */
/*  Session types                                                      */
/* ------------------------------------------------------------------ */

interface SessionState {
  sessionId?: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastAccessAt: number;
  queue: Promise<void>;
  activeRequests: number;
  closed: boolean;
  auth?: SessionAuth;
  /**
   * GitLab principal that created the session when per-request credentials
   * are in use. Requests carrying another principal's credential are treated
   * as if the session did not exist.
   */
  ownerKey?: string;
  rateLimit: SessionRateLimitState;
}

interface SseSessionState {
  sessionId: string;
  server: McpServer;
  transport: SSEServerTransport;
  lastAccessAt: number;
  closed: boolean;
  rateLimit: SessionRateLimitState;
}

interface SessionRateLimitState {
  windowStart: number;
  count: number;
}

/**
 * Session IDs act as bearer handles for stateful sessions, so logs carry only
 * a short digest that still lets operators correlate lines for one session.
 */
export function sessionLogId(sessionId: string | undefined): string | undefined {
  if (!sessionId) {
    return undefined;
  }

  return `sha256:${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 12)}`;
}

/* ------------------------------------------------------------------ */
/*  Exported factory — testable                                        */
/* ------------------------------------------------------------------ */

export interface SetupMcpHttpAppDeps {
  context: AppContext;
  env: AppContext["env"];
  logger: AppContext["logger"];
  metrics?: MetricsRegistry;
}

export interface SetupMcpHttpAppResult {
  app: Express;
  sessions: Map<string, SessionState>;
  pendingSessions: Set<SessionState>;
  sseSessions: Map<string, SseSessionState>;
  closeSession: (
    sessionId: string,
    reason: "transport-close" | "idle-timeout" | "shutdown"
  ) => Promise<void>;
  closeSseSession: (
    sessionId: string,
    reason: "client-close" | "connect-error" | "idle-timeout" | "shutdown"
  ) => Promise<void>;
  garbageCollectSessions: () => Promise<void>;
  shutdown: (httpServer: HttpServer, gcInterval: ReturnType<typeof setInterval>) => Promise<void>;
}

interface InstallMcpOAuthRoutesOptions {
  provider: GitLabMcpOAuthProvider;
  issuerUrl: URL;
  scopesSupported: string[];
  resourceName: string;
  resourceServerUrl: URL;
}

function installMcpOAuthRoutes(app: Express, options: InstallMcpOAuthRoutesOptions): void {
  const pathPrefix = getUrlPathPrefix(options.issuerUrl);
  const rateLimit = {
    keyGenerator: (req: Request) => resolveClientIpRateLimitKey(req)
  };
  const routerOptions = {
    provider: options.provider,
    issuerUrl: options.issuerUrl,
    baseUrl: options.issuerUrl,
    scopesSupported: options.scopesSupported,
    resourceName: options.resourceName,
    resourceServerUrl: options.resourceServerUrl,
    authorizationOptions: { rateLimit },
    tokenOptions: { rateLimit },
    revocationOptions: { rateLimit },
    clientRegistrationOptions: { rateLimit }
  };

  if (!options.provider.allowRefreshTokens) {
    // The SDK always advertises refresh_token; serve corrected metadata first.
    const rootMetadata = withoutRefreshGrant(
      pathPrefix
        ? createPathAwareOAuthMetadata(options)
        : createOAuthMetadata({
            provider: options.provider,
            issuerUrl: options.issuerUrl,
            baseUrl: options.issuerUrl,
            scopesSupported: options.scopesSupported
          })
    );
    app.use("/.well-known/oauth-authorization-server", metadataHandler(rootMetadata));
  }

  if (pathPrefix) {
    const oauthMetadata = withoutRefreshGrantIfDisabled(
      createPathAwareOAuthMetadata(options),
      options.provider
    );
    const protectedResourceMetadata = createPathAwareProtectedResourceMetadata(
      options,
      oauthMetadata
    );

    for (const route of getPrefixedOAuthMetadataRoutes(
      "/.well-known/oauth-authorization-server",
      pathPrefix
    )) {
      app.use(route, metadataHandler(oauthMetadata));
    }

    for (const route of getPrefixedOAuthMetadataRoutes(
      "/.well-known/oauth-protected-resource",
      pathPrefix
    )) {
      app.use(route, metadataHandler(protectedResourceMetadata));
    }
  }

  app.get(options.provider.callbackUrl.pathname, (req, res, next) => {
    void options.provider.handleCallback(req, res).catch(next);
  });
  app.post(
    options.provider.consentUrl.pathname,
    express.urlencoded({ extended: false, limit: "16kb" }),
    (req, res, next) => {
      void options.provider.handleConsent(req, res).catch(next);
    }
  );

  app.use(mcpAuthRouter(routerOptions));

  if (pathPrefix) {
    app.use(pathPrefix, mcpAuthRouter(routerOptions));
  }
}

function withoutRefreshGrant(metadata: OAuthMetadata): OAuthMetadata {
  return {
    ...metadata,
    grant_types_supported: (metadata.grant_types_supported ?? ["authorization_code"]).filter(
      (grantType) => grantType !== "refresh_token"
    )
  };
}

function withoutRefreshGrantIfDisabled(
  metadata: OAuthMetadata,
  provider: GitLabMcpOAuthProvider
): OAuthMetadata {
  return provider.allowRefreshTokens ? metadata : withoutRefreshGrant(metadata);
}

function createPathAwareOAuthMetadata(options: InstallMcpOAuthRoutesOptions): OAuthMetadata {
  const metadata = createOAuthMetadata({
    provider: options.provider,
    issuerUrl: options.issuerUrl,
    baseUrl: options.issuerUrl,
    scopesSupported: options.scopesSupported
  });

  return {
    ...metadata,
    authorization_endpoint: buildUrlWithPathPrefix(options.issuerUrl, "authorize"),
    token_endpoint: buildUrlWithPathPrefix(options.issuerUrl, "token"),
    registration_endpoint: metadata.registration_endpoint
      ? buildUrlWithPathPrefix(options.issuerUrl, "register")
      : undefined,
    revocation_endpoint: metadata.revocation_endpoint
      ? buildUrlWithPathPrefix(options.issuerUrl, "revoke")
      : undefined
  };
}

function createPathAwareProtectedResourceMetadata(
  options: InstallMcpOAuthRoutesOptions,
  oauthMetadata: OAuthMetadata
): OAuthProtectedResourceMetadata {
  return {
    resource: options.resourceServerUrl.href,
    authorization_servers: [oauthMetadata.issuer],
    scopes_supported: options.scopesSupported,
    resource_name: options.resourceName
  };
}

function buildUrlWithPathPrefix(baseUrl: URL, routeName: string): string {
  const url = new URL(baseUrl.href);
  const pathPrefix = getUrlPathPrefix(baseUrl);
  url.pathname = `${pathPrefix}/${routeName}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

function getUrlPathPrefix(url: URL): string {
  return url.pathname.replace(/\/+$/, "");
}

function getConfiguredServerPathPrefix(env: AppContext["env"]): string {
  return env.MCP_SERVER_URL ? getUrlPathPrefix(new URL(env.MCP_SERVER_URL)) : "";
}

function resolveClientIpRateLimitKey(req: Request): string {
  return normalizeClientIpForRateLimit(req.ip || req.socket.remoteAddress || "unknown");
}

function isMcpRequestPath(path: string, pathPrefix: string): boolean {
  return path === "/mcp" || (pathPrefix.length > 0 && path === `${pathPrefix}/mcp`);
}

function isDownloadRequestPath(path: string, pathPrefix: string): boolean {
  return (
    path.startsWith("/downloads/") ||
    (pathPrefix.length > 0 && path.startsWith(`${pathPrefix}/downloads/`))
  );
}

function isMcpTransportPath(path: string, pathPrefix: string): boolean {
  const transportPaths = ["/mcp", "/sse", "/messages"];
  return transportPaths.some(
    (transportPath) =>
      path === transportPath || (pathPrefix.length > 0 && path === `${pathPrefix}${transportPath}`)
  );
}

function getPrefixedOAuthMetadataRoutes(metadataRoute: string, pathPrefix: string): string[] {
  return Array.from(
    new Set([metadataRoute, `${metadataRoute}${pathPrefix}`, `${pathPrefix}${metadataRoute}`])
  );
}

export function setupMcpHttpApp(deps: SetupMcpHttpAppDeps): SetupMcpHttpAppResult {
  const { context, env: appEnv, logger: appLogger } = deps;
  const metrics = appEnv.MCP_METRICS_ENABLED ? (deps.metrics ?? new MetricsRegistry()) : undefined;
  const configuredPathPrefix = getConfiguredServerPathPrefix(appEnv);
  const gitLabApiUrlPolicy = buildGitLabApiUrlPolicy(appEnv);
  const gitLabAuthValidator = new GitLabAuthValidator({
    ttlMs: appEnv.GITLAB_AUTH_VALIDATION_TTL_SECONDS * 1_000,
    timeoutMs: appEnv.GITLAB_AUTH_VALIDATION_TIMEOUT_MS
  });

  const requestPolicy = buildHttpRequestPolicy(appEnv);
  const app = express();
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  app.set("trust proxy", appEnv.MCP_TRUST_PROXY ? 1 : false);
  if (metrics) {
    app.use((req, res, next) => {
      const route = classifyHttpRoute(req.path, configuredPathPrefix);
      res.once("finish", () => metrics.recordHttpRequest(req.method, route, res.statusCode));
      next();
    });
  }
  app.use((req, res, next) => {
    if (!isRequestHostAllowed(req.header("host"), requestPolicy)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32015, message: "Host header is not allowed" },
        id: null
      });
      return;
    }

    if (!isRequestOriginAllowed(req.header("origin"), requestPolicy)) {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32016, message: "Origin header is not allowed" },
        id: null
      });
      return;
    }

    next();
  });
  const ipRateLimiter = new FixedWindowRateLimiter({
    limit: appEnv.MAX_REQUESTS_PER_MINUTE_PER_IP,
    windowMs: 60_000
  });
  app.use((req, res, next) => {
    const isMcpRequest = isMcpRequestPath(req.path, configuredPathPrefix);
    const isMcpTransportRequest = isMcpTransportPath(req.path, configuredPathPrefix);
    const isDownloadRequest = isDownloadRequestPath(req.path, configuredPathPrefix);
    if (!isMcpTransportRequest && !isDownloadRequest) {
      next();
      return;
    }

    const decision = ipRateLimiter.consume(resolveClientIpRateLimitKey(req));
    if (decision.allowed) {
      next();
      return;
    }

    const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    metrics?.incrementRateLimit("ip");
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.setHeader("X-RateLimit-Limit", String(decision.limit));
    res.setHeader("X-RateLimit-Remaining", "0");
    if (isMcpRequest) {
      res.status(429).json({
        jsonrpc: "2.0",
        error: {
          code: -32017,
          message: `IP rate limit exceeded: max ${decision.limit} requests/minute`
        },
        id: null
      });
      return;
    }
    if (isDownloadRequest) {
      res.status(429).json({
        error: `IP rate limit exceeded: max ${decision.limit} requests/minute`
      });
      return;
    }
    res.status(429).send(`IP rate limit exceeded: max ${decision.limit} requests/minute`);
  });
  app.use((req, res, next) => {
    const expectedToken = appEnv.MCP_HTTP_AUTH_TOKEN;
    if (!expectedToken || !isMcpTransportPath(req.path, configuredPathPrefix)) {
      next();
      return;
    }

    if (verifyMcpHttpBearerToken(req.header("authorization"), expectedToken)) {
      next();
      return;
    }

    res.setHeader("WWW-Authenticate", 'Bearer realm="gitlab-mcp"');
    metrics?.incrementAuthFailure("mcp_http_bearer");
    if (isMcpRequestPath(req.path, configuredPathPrefix)) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: {
          code: -32014,
          message: "Missing or invalid MCP HTTP bearer token"
        },
        id: null
      });
      return;
    }

    res.status(401).send("Missing or invalid MCP HTTP bearer token");
  });
  app.use(express.json({ limit: appEnv.MCP_HTTP_MAX_BODY_BYTES }));
  app.use(
    (error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (!isMcpRequestPath(req.path, configuredPathPrefix) || !isJsonBodyParserError(error)) {
        next(error);
        return;
      }

      if (error.type === "entity.too.large") {
        res.status(413).json({
          jsonrpc: "2.0",
          error: {
            code: -32013,
            message: `JSON payload exceeds the ${String(appEnv.MCP_HTTP_MAX_BODY_BYTES)}-byte limit (MCP_HTTP_MAX_BODY_BYTES)`
          },
          id: null
        });
        return;
      }

      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32700,
          message: "Invalid JSON payload"
        },
        id: null
      });
    }
  );

  const sessions = new Map<string, SessionState>();
  const pendingSessions = new Set<SessionState>();
  const sseSessions = new Map<string, SseSessionState>();
  if (metrics) {
    app.get("/metrics", (req, res) => {
      const expectedToken = appEnv.MCP_METRICS_AUTH_TOKEN ?? appEnv.MCP_HTTP_AUTH_TOKEN;
      if (expectedToken && !verifyMcpHttpBearerToken(req.header("authorization"), expectedToken)) {
        metrics.incrementAuthFailure("metrics_bearer");
        res.setHeader("WWW-Authenticate", 'Bearer realm="gitlab-mcp-metrics"');
        res.status(401).send("Metrics authentication required");
        return;
      }

      res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.status(200).send(
        metrics.render({
          streamable: sessions.size,
          pending: pendingSessions.size,
          sse: sseSessions.size
        })
      );
    });
  }
  const oauthIssuerUrl = appEnv.GITLAB_MCP_OAUTH
    ? new URL(appEnv.MCP_SERVER_URL ?? `http://${appEnv.HTTP_HOST}:${String(appEnv.HTTP_PORT)}`)
    : undefined;
  const oauthScopes = resolveOauthScopes(
    appEnv.GITLAB_OAUTH_SCOPES,
    appEnv.GITLAB_PERMISSION_MODE === "readonly"
  );
  const oauthProvider =
    appEnv.GITLAB_MCP_OAUTH && oauthIssuerUrl
      ? createGitLabMcpOAuthProvider(appEnv.GITLAB_API_URL, {
          applicationId: appEnv.GITLAB_OAUTH_APP_ID!,
          applicationSecret: appEnv.GITLAB_OAUTH_APP_SECRET,
          callbackUrl: buildUrlWithPathPrefix(oauthIssuerUrl, "callback"),
          consentUrl: buildUrlWithPathPrefix(oauthIssuerUrl, "consent"),
          allowRefreshTokens: !appEnv.GITLAB_MCP_OAUTH_DISABLE_REFRESH_TOKENS,
          stateSecret: appEnv.GITLAB_MCP_OAUTH_STATE_SECRET!,
          previousStateSecret: appEnv.GITLAB_MCP_OAUTH_STATE_SECRET_PREVIOUS,
          scopes: oauthScopes,
          resourceServerUrl: oauthIssuerUrl.href,
          resourceName: appEnv.MCP_SERVER_NAME,
          clientTtlSeconds: appEnv.GITLAB_MCP_OAUTH_CLIENT_TTL_SECONDS,
          codeTtlSeconds: appEnv.GITLAB_MCP_OAUTH_CODE_TTL_SECONDS,
          allowedGroups: appEnv.GITLAB_OAUTH_ALLOWED_GROUPS,
          groupCacheTtlMs: appEnv.GITLAB_OAUTH_GROUP_CACHE_TTL_SECONDS * 1_000,
          groupCacheMaxEntries: appEnv.GITLAB_OAUTH_GROUP_CACHE_MAX_ENTRIES,
          timeoutMs: appEnv.GITLAB_HTTP_TIMEOUT_MS
        })
      : undefined;
  const oauthBearerAuth =
    appEnv.GITLAB_MCP_OAUTH && oauthProvider && oauthIssuerUrl
      ? requireBearerAuth({
          verifier: oauthProvider,
          requiredScopes: [],
          resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(oauthIssuerUrl)
        })
      : undefined;

  if (appEnv.GITLAB_MCP_OAUTH && oauthProvider && oauthIssuerUrl) {
    installMcpOAuthRoutes(app, {
      provider: oauthProvider,
      issuerUrl: oauthIssuerUrl,
      scopesSupported: oauthScopes,
      resourceName: appEnv.MCP_SERVER_NAME,
      resourceServerUrl: oauthIssuerUrl
    });
  }

  /* ---- /healthz ---- */

  app.get("/healthz", (_req, res) => {
    res.status(200).json({
      status: hasReachedSessionCapacity({
        streamableSessions: sessions.size,
        pendingSessions: pendingSessions.size,
        sseSessions: sseSessions.size,
        maxSessions: appEnv.MAX_SESSIONS
      })
        ? "degraded"
        : "ok",
      server: appEnv.MCP_SERVER_NAME,
      version: appEnv.MCP_SERVER_VERSION,
      activeSessions: sessions.size,
      activeSseSessions: sseSessions.size,
      pendingSessions: pendingSessions.size,
      maxSessions: appEnv.MAX_SESSIONS,
      remoteAuthorization: appEnv.REMOTE_AUTHORIZATION,
      mcpOAuth: appEnv.GITLAB_MCP_OAUTH,
      statelessMode: appEnv.OAUTH_STATELESS_MODE,
      permissionMode: appEnv.GITLAB_PERMISSION_MODE,
      readOnlyMode: appEnv.GITLAB_PERMISSION_MODE === "readonly",
      sseEnabled: appEnv.SSE
    });
  });

  /* ---- Download proxy endpoints ---- */

  const downloadRateLimiter = new FixedWindowRateLimiter({
    limit: appEnv.MAX_REQUESTS_PER_MINUTE,
    windowMs: 60_000
  });

  const downloadProxyHandler: express.RequestHandler = async (req, res) => {
    try {
      const resource = getDownloadResourceFromRequest(req);
      const auth = await resolveDownloadAuth(req, resource);
      if (!auth) {
        if (appEnv.MCP_HTTP_AUTH_TOKEN) {
          res.setHeader("WWW-Authenticate", 'Bearer realm="gitlab-mcp-downloads"');
        }
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const downloadRateDecision = downloadRateLimiter.consume(
        createHash("sha256").update(auth.header).update("\0").update(auth.token).digest("base64url")
      );
      if (!downloadRateDecision.allowed) {
        metrics?.incrementRateLimit("download");
        res.setHeader(
          "Retry-After",
          String(Math.max(1, Math.ceil(downloadRateDecision.retryAfterMs / 1_000)))
        );
        res.status(429).json({ error: "Rate limit exceeded" });
        return;
      }

      const gitLabTarget = buildDownloadGitLabTarget(resource, appEnv);
      const apiUrl = getDownloadApiUrl(req, auth.apiUrl);
      const baseUrl = `${apiUrl.replace(/\/+$/, "")}/`;
      const url = new URL(gitLabTarget.path.replace(/^\//, ""), baseUrl);
      const expectedPrefix = new URL(gitLabTarget.expectedPathPrefix.replace(/^\//, ""), baseUrl);
      if (
        url.origin !== expectedPrefix.origin ||
        !url.pathname.startsWith(expectedPrefix.pathname)
      ) {
        throw new DownloadClientError("Download path escaped its expected GitLab API endpoint");
      }
      const observedFetch: typeof fetch = async (input, init) => {
        const startedAt = performance.now();
        try {
          const response = await fetch(input, init);
          metrics?.observeGitLabRequest(
            init?.method ?? "GET",
            response.status,
            performance.now() - startedAt
          );
          return response;
        } catch (error) {
          metrics?.observeGitLabRequest(
            init?.method ?? "GET",
            "network_error",
            performance.now() - startedAt
          );
          throw error;
        }
      };
      const gitLabResponse = await fetchDownloadWithSafeRedirects(
        url,
        {
          method: "GET",
          headers: toGitLabDownloadHeaders(auth),
          signal: AbortSignal.timeout(appEnv.GITLAB_HTTP_TIMEOUT_MS)
        },
        { fetchImpl: observedFetch }
      );

      if (!gitLabResponse.ok) {
        res.status(gitLabResponse.status).json({
          error: `GitLab API error: ${gitLabResponse.status} ${gitLabResponse.statusText}`
        });
        return;
      }

      copyDownloadResponseHeaders(gitLabResponse, res);

      if (!gitLabResponse.body) {
        res.status(502).json({ error: "No response body from GitLab" });
        return;
      }

      await pipeline(
        Readable.fromWeb(gitLabResponse.body as unknown as NodeReadableStream<Uint8Array>),
        res
      );
    } catch (error) {
      appLogger.error({ err: error }, "Download proxy request failed");
      if (!res.headersSent) {
        const message = error instanceof Error ? error.message : "Failed to proxy download";
        const status =
          isDownloadClientError(error) || isClientHeaderValidationError(error) ? 400 : 502;
        res.status(status).json({ error: message });
      }
    }
  };
  app.get("/downloads/:type", downloadProxyHandler);
  if (configuredPathPrefix) {
    app.get(`${configuredPathPrefix}/downloads/:type`, downloadProxyHandler);
  }

  /* ---- SSE endpoints ---- */

  if (appEnv.SSE) {
    const createSseConnectHandler =
      (messageEndpoint: string): express.RequestHandler =>
      async (req, res) => {
        let sessionId: string | undefined;
        try {
          const parsedAuth = parseRequestAuth(req);
          const fallbackToken = appEnv.REMOTE_AUTHORIZATION
            ? undefined
            : appEnv.GITLAB_PERSONAL_ACCESS_TOKEN;

          if (
            hasReachedSessionCapacity({
              streamableSessions: sessions.size,
              pendingSessions: pendingSessions.size,
              sseSessions: sseSessions.size,
              maxSessions: appEnv.MAX_SESSIONS
            })
          ) {
            res.status(503).send(`Maximum ${appEnv.MAX_SESSIONS} concurrent sessions reached`);
            return;
          }

          const server = createMcpServer(context);
          const transport = new SSEServerTransport(messageEndpoint, res);
          sessionId = transport.sessionId;
          const state: SseSessionState = {
            sessionId,
            server,
            transport,
            lastAccessAt: Date.now(),
            closed: false,
            rateLimit: {
              windowStart: Date.now(),
              count: 0
            }
          };
          sseSessions.set(sessionId, state);
          const currentSessionId = sessionId;

          res.on("close", () => {
            void closeSseSession(currentSessionId, "client-close");
          });

          await runWithSessionAuth(
            {
              sessionId,
              token: parsedAuth?.token ?? fallbackToken,
              apiUrl: parsedAuth?.apiUrl ?? appEnv.GITLAB_API_URL,
              header: parsedAuth?.header,
              updatedAt: Date.now()
            },
            async () => {
              await server.connect(transport);
            }
          );
          appLogger.info({ sessionId: sessionLogId(sessionId) }, "MCP SSE session initialized");
        } catch (error) {
          if (sessionId) {
            await closeSseSession(sessionId, "connect-error");
          }
          appLogger.error(
            { err: error, sessionId: sessionLogId(sessionId) },
            "Failed to initialize SSE session"
          );
          if (!res.headersSent) {
            res.status(500).send("Failed to initialize SSE session");
          }
        }
      };

    const ssePostMessageHandler: express.RequestHandler = async (req, res) => {
      let sessionId: string | undefined;
      try {
        sessionId = String(req.query.sessionId ?? "");
        if (!sessionId) {
          res.status(400).send("Missing sessionId");
          return;
        }

        const session = sseSessions.get(sessionId);
        if (!session || session.closed) {
          res.status(400).send("No transport found for sessionId");
          return;
        }

        if (!checkSessionRateLimit(session)) {
          metrics?.incrementRateLimit("session");
          res
            .status(429)
            .send(
              `SSE session rate limit exceeded: max ${appEnv.MAX_REQUESTS_PER_MINUTE} requests/minute`
            );
          return;
        }

        const parsedAuth = parseRequestAuth(req);
        const fallbackToken = appEnv.REMOTE_AUTHORIZATION
          ? undefined
          : appEnv.GITLAB_PERSONAL_ACCESS_TOKEN;
        session.lastAccessAt = Date.now();

        await runWithSessionAuth(
          {
            sessionId,
            token: parsedAuth?.token ?? fallbackToken,
            apiUrl: parsedAuth?.apiUrl ?? appEnv.GITLAB_API_URL,
            header: parsedAuth?.header,
            updatedAt: Date.now()
          },
          async () => {
            await session.transport.handlePostMessage(req, res, req.body);
          }
        );
      } catch (error) {
        appLogger.error(
          { err: error, sessionId: sessionLogId(sessionId) },
          "SSE post message failed"
        );
        if (!res.headersSent) {
          res.status(500).send("SSE message processing failed");
        }
      }
    };

    app.get("/sse", createSseConnectHandler("/messages"));
    app.post("/messages", ssePostMessageHandler);
    if (configuredPathPrefix) {
      app.get(
        `${configuredPathPrefix}/sse`,
        createSseConnectHandler(`${configuredPathPrefix}/messages`)
      );
      app.post(`${configuredPathPrefix}/messages`, ssePostMessageHandler);
    }
  }

  /* ---- /mcp (streamable HTTP) ---- */

  const mcpOAuthAuthMiddleware: express.RequestHandler = async (req, res, next) => {
    if (!oauthBearerAuth) {
      next();
      return;
    }

    if (req.header("private-token")?.trim() || req.header("job-token")?.trim()) {
      if (appEnv.GITLAB_OAUTH_ALLOWED_GROUPS.length > 0) {
        sendInvalidGitLabAuthResponse(res);
        metrics?.incrementAuthFailure("mcp_oauth");
        return;
      }
      try {
        const auth = parseRequestAuth(req);
        if (auth?.token && auth.header && (await validateRequestAuth(auth))) {
          next();
          return;
        }
      } catch (error) {
        if (isClientHeaderValidationError(error)) {
          res.status(400).json({
            jsonrpc: "2.0",
            error: { code: -32012, message: error.message },
            id: null
          });
          return;
        }
        throw error;
      }

      sendInvalidGitLabAuthResponse(res);
      metrics?.incrementAuthFailure("mcp_oauth");
      return;
    }

    let oauthAccepted = false;
    res.once("finish", () => {
      if (!oauthAccepted && res.statusCode === 401) {
        metrics?.incrementAuthFailure("mcp_oauth");
      }
    });
    oauthBearerAuth(req, res, (error?: unknown) => {
      oauthAccepted = true;
      next(error);
    });
  };

  const mcpRequestHandler: express.RequestHandler = async (req, res) => {
    const incomingSessionId = req.header("mcp-session-id") ?? undefined;
    let session = incomingSessionId ? sessions.get(incomingSessionId) : undefined;
    let createdSession = false;

    try {
      const parsedAuth = parseRequestAuth(req);

      if ((appEnv.REMOTE_AUTHORIZATION || appEnv.GITLAB_MCP_OAUTH) && !parsedAuth?.token) {
        metrics?.incrementAuthFailure(appEnv.REMOTE_AUTHORIZATION ? "remote_gitlab" : "mcp_oauth");
        res.status(401).json({
          jsonrpc: "2.0",
          error: {
            code: -32010,
            message: appEnv.REMOTE_AUTHORIZATION
              ? "Missing remote authorization token. Provide 'Authorization: Bearer <token>', 'Private-Token', or 'Job-Token'."
              : "Missing OAuth authorization token. Provide 'Authorization: Bearer <token>', 'Private-Token', or 'Job-Token'."
          },
          id: null
        });
        return;
      }

      if (appEnv.REMOTE_AUTHORIZATION && appEnv.ENABLE_DYNAMIC_API_URL && !parsedAuth?.apiUrl) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32011,
            message:
              "Missing 'X-GitLab-API-URL' while ENABLE_DYNAMIC_API_URL=true and REMOTE_AUTHORIZATION=true."
          },
          id: null
        });
        return;
      }

      if (
        appEnv.REMOTE_AUTHORIZATION &&
        parsedAuth?.token &&
        parsedAuth.header &&
        !(await validateRequestAuth(parsedAuth))
      ) {
        metrics?.incrementAuthFailure("remote_gitlab");
        sendInvalidGitLabAuthResponse(res);
        return;
      }

      if (appEnv.OAUTH_STATELESS_MODE) {
        await handleStatelessMcpRequest(req, res, parsedAuth);
        return;
      }

      const requestOwner = await resolveSessionOwner(req, parsedAuth);
      if (session?.ownerKey && session.ownerKey !== requestOwner) {
        appLogger.warn(
          { sessionId: sessionLogId(incomingSessionId), method: req.method },
          "Rejected a session request authenticated as a different GitLab principal"
        );
        session = undefined;
      }

      if (incomingSessionId && !session) {
        res.status(404).json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Unknown session"
          },
          id: null
        });
        return;
      }

      if (!session) {
        if (req.method !== "POST") {
          res.status(400).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Session not initialized. First call must be a POST initialize request."
            },
            id: null
          });
          return;
        }

        if (
          hasReachedSessionCapacity({
            streamableSessions: sessions.size,
            pendingSessions: pendingSessions.size,
            sseSessions: sseSessions.size,
            maxSessions: appEnv.MAX_SESSIONS
          })
        ) {
          res.status(503).json({
            jsonrpc: "2.0",
            error: {
              code: -32002,
              message: `Maximum ${appEnv.MAX_SESSIONS} concurrent sessions reached`
            },
            id: null
          });
          return;
        }

        session = await createSession(parsedAuth, requestOwner);
        createdSession = true;
      } else {
        refreshSessionAuth(session, parsedAuth);
      }

      if (!session) {
        throw new Error("Session state missing after initialization");
      }
      const activeSession = session;

      if (!checkSessionRateLimit(activeSession)) {
        metrics?.incrementRateLimit("session");
        res.status(429).json({
          jsonrpc: "2.0",
          error: {
            code: -32003,
            message: `Rate limit exceeded: max ${appEnv.MAX_REQUESTS_PER_MINUTE} requests/min per session`
          },
          id: null
        });
        return;
      }

      // Run with this request's own credential rather than whatever the
      // session stores when the queued task starts, so a concurrent request
      // can never lend its token to another queued call.
      const requestAuth = parsedAuth;
      await runSessionRequest(activeSession, req.method, async () => {
        const runtimeAuth = buildRuntimeAuth(activeSession, requestAuth);
        await runWithSessionAuth(runtimeAuth, async () => {
          await activeSession.transport.handleRequest(req, res, req.body);
        });
      });
    } catch (error) {
      appLogger.error(
        {
          err: error,
          method: req.method,
          sessionId: sessionLogId(incomingSessionId)
        },
        "MCP HTTP request failed"
      );

      if (!res.headersSent && isClientHeaderValidationError(error)) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32012,
            message: error.message
          },
          id: null
        });
        return;
      }

      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error"
          },
          id: null
        });
      }
    } finally {
      if (createdSession && session) {
        await discardPendingSessionIfUninitialized(session);
      }
    }
  };

  app.all("/mcp", mcpOAuthAuthMiddleware, mcpRequestHandler);
  if (configuredPathPrefix) {
    app.all(`${configuredPathPrefix}/mcp`, mcpOAuthAuthMiddleware, mcpRequestHandler);
  }

  /* ---- Internal helpers (closures) ---- */

  async function handleStatelessMcpRequest(
    req: express.Request,
    res: express.Response,
    auth?: SessionAuth
  ): Promise<void> {
    const server = createMcpServer(context);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: appEnv.HTTP_JSON_ONLY
    });

    transport.onerror = (error) => {
      appLogger.error({ err: error }, "MCP stateless transport error");
    };

    const fallbackToken =
      appEnv.REMOTE_AUTHORIZATION || appEnv.GITLAB_MCP_OAUTH
        ? undefined
        : appEnv.GITLAB_PERSONAL_ACCESS_TOKEN;

    try {
      await server.connect(transport);
      await runWithSessionAuth(
        {
          sessionId: undefined,
          token: auth?.token ?? fallbackToken,
          apiUrl: auth?.apiUrl ?? appEnv.GITLAB_API_URL,
          header: auth?.header,
          updatedAt: auth?.updatedAt ?? Date.now()
        },
        async () => {
          await transport.handleRequest(req, res, req.body);
        }
      );
    } finally {
      try {
        await transport.close();
      } catch (error) {
        appLogger.warn({ err: error }, "Failed to close stateless transport cleanly");
      }

      try {
        await server.close();
      } catch (error) {
        appLogger.warn({ err: error }, "Failed to close stateless MCP server cleanly");
      }
    }
  }

  async function createSession(
    initialAuth?: SessionAuth,
    ownerKey?: string
  ): Promise<SessionState> {
    const server = createMcpServer(context);
    const state: SessionState = {
      server,
      transport: undefined as unknown as StreamableHTTPServerTransport,
      lastAccessAt: Date.now(),
      queue: Promise.resolve(),
      activeRequests: 0,
      closed: false,
      auth: initialAuth,
      ownerKey,
      rateLimit: {
        windowStart: Date.now(),
        count: 0
      }
    };

    pendingSessions.add(state);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: appEnv.HTTP_JSON_ONLY,
      onsessioninitialized: (sessionId) => {
        state.sessionId = sessionId;
        state.lastAccessAt = Date.now();
        sessions.set(sessionId, state);
        pendingSessions.delete(state);
        appLogger.info({ sessionId: sessionLogId(sessionId) }, "MCP session initialized");
      },
      onsessionclosed: async (sessionId) => {
        await closeSession(sessionId, "transport-close");
      }
    });

    state.transport = transport;

    transport.onerror = (error) => {
      appLogger.error(
        { err: error, sessionId: sessionLogId(state.sessionId) },
        "MCP transport error"
      );
    };

    try {
      await server.connect(transport);
      return state;
    } catch (error) {
      pendingSessions.delete(state);

      if (state.sessionId) {
        await closeSession(state.sessionId, "transport-close");
        throw error;
      }

      state.closed = true;
      try {
        await transport.close();
      } catch (closeError) {
        appLogger.warn({ err: closeError }, "Failed to close transport after session init failure");
      }

      try {
        await server.close();
      } catch (closeError) {
        appLogger.warn(
          { err: closeError },
          "Failed to close MCP server after session init failure"
        );
      }

      throw error;
    }
  }

  function checkSessionRateLimit(session: { rateLimit: SessionRateLimitState }): boolean {
    const now = Date.now();
    const oneMinute = 60_000;

    if (now - session.rateLimit.windowStart >= oneMinute) {
      session.rateLimit.windowStart = now;
      session.rateLimit.count = 0;
    }

    if (session.rateLimit.count >= appEnv.MAX_REQUESTS_PER_MINUTE) {
      return false;
    }

    session.rateLimit.count += 1;
    return true;
  }

  function refreshSessionAuth(session: SessionState, auth?: SessionAuth): void {
    if (!auth) {
      return;
    }

    session.auth = auth;
    session.lastAccessAt = Date.now();
  }

  function buildRuntimeAuth(
    session: SessionState,
    requestAuth?: SessionAuth
  ): SessionAuth | undefined {
    const fallbackToken =
      appEnv.REMOTE_AUTHORIZATION || appEnv.GITLAB_MCP_OAUTH
        ? undefined
        : appEnv.GITLAB_PERSONAL_ACCESS_TOKEN;
    const auth = requestAuth?.token ? requestAuth : session.auth;

    return {
      sessionId: session.sessionId,
      token: auth?.token ?? fallbackToken,
      apiUrl: auth?.apiUrl ?? appEnv.GITLAB_API_URL,
      header: auth?.header,
      updatedAt: auth?.updatedAt ?? Date.now()
    };
  }

  /**
   * Identify the GitLab principal behind a request that carries its own
   * credential. Sessions are bound to this key at initialize so that knowing
   * a session ID is not enough to drive another user's session. Returns
   * undefined when the server uses its own configured credentials.
   */
  async function resolveSessionOwner(
    req: express.Request,
    auth?: SessionAuth
  ): Promise<string | undefined> {
    if (!(appEnv.REMOTE_AUTHORIZATION || appEnv.GITLAB_MCP_OAUTH) || !auth?.token) {
      return undefined;
    }

    const apiUrl = auth.apiUrl ?? appEnv.GITLAB_API_URL;
    const oauthUserId = (req as express.Request & { auth?: AuthInfo }).auth?.extra?.gitlabUserId;
    if (typeof oauthUserId === "string" && oauthUserId.length > 0) {
      return `${apiUrl}#user:${oauthUserId}`;
    }

    if (auth.header) {
      const validation = await gitLabAuthValidator.authenticate({
        token: auth.token,
        header: auth.header,
        apiUrl
      });
      if (validation.valid && validation.principal) {
        return `${apiUrl}#${validation.principal}`;
      }
    }

    const tokenDigest = createHash("sha256")
      .update(auth.header ?? "", "utf8")
      .update("\0")
      .update(auth.token, "utf8")
      .digest("hex");
    return `${apiUrl}#token:${tokenDigest}`;
  }

  async function resolveDownloadAuth(
    req: express.Request,
    resource: DownloadTokenResource
  ): Promise<(SessionAuth & { token: string; header: GitLabAuthHeader }) | undefined> {
    const encryptedToken = getSingleQueryValue(req.query._token);
    if (encryptedToken) {
      const payload = decryptDownloadToken(encryptedToken, {
        secret: appEnv.GITLAB_DOWNLOAD_TOKEN_SECRET
      });
      if (!payload || !downloadTokenResourceMatches(payload, resource)) {
        throw new DownloadClientError("Invalid or expired download token");
      }

      return {
        token: payload.token,
        header: payload.header,
        apiUrl: payload.apiUrl,
        updatedAt: Date.now()
      };
    }

    if (
      appEnv.MCP_HTTP_AUTH_TOKEN &&
      !verifyMcpHttpBearerToken(req.header("authorization"), appEnv.MCP_HTTP_AUTH_TOKEN)
    ) {
      metrics?.incrementAuthFailure("mcp_http_bearer");
      return undefined;
    }

    const parsedAuth = parseRequestAuth(req);
    if (appEnv.GITLAB_MCP_OAUTH) {
      if (!parsedAuth?.token || !parsedAuth.header) {
        metrics?.incrementAuthFailure("mcp_oauth");
        return undefined;
      }

      if (parsedAuth.header === "authorization") {
        try {
          await oauthProvider?.verifyAccessToken(parsedAuth.token);
        } catch {
          metrics?.incrementAuthFailure("mcp_oauth");
          return undefined;
        }

        if (!oauthProvider) {
          metrics?.incrementAuthFailure("mcp_oauth");
          return undefined;
        }
      } else {
        if (
          appEnv.GITLAB_OAUTH_ALLOWED_GROUPS.length > 0 ||
          !(await validateRequestAuth(parsedAuth))
        ) {
          metrics?.incrementAuthFailure("mcp_oauth");
          return undefined;
        }
      }

      return {
        token: parsedAuth.token,
        header: parsedAuth.header,
        apiUrl: parsedAuth.apiUrl,
        updatedAt: parsedAuth.updatedAt
      };
    }

    if (appEnv.REMOTE_AUTHORIZATION) {
      if (!parsedAuth?.token || !parsedAuth.header || !(await validateRequestAuth(parsedAuth))) {
        metrics?.incrementAuthFailure("remote_gitlab");
        return undefined;
      }

      return {
        token: parsedAuth.token,
        header: parsedAuth.header,
        apiUrl: parsedAuth.apiUrl,
        updatedAt: parsedAuth.updatedAt
      };
    }

    if (appEnv.MCP_HTTP_AUTH_TOKEN) {
      if (appEnv.GITLAB_PERSONAL_ACCESS_TOKEN) {
        return {
          token: appEnv.GITLAB_PERSONAL_ACCESS_TOKEN,
          header: "private-token",
          updatedAt: Date.now()
        };
      }

      if (appEnv.GITLAB_JOB_TOKEN) {
        return {
          token: appEnv.GITLAB_JOB_TOKEN,
          header: "job-token",
          updatedAt: Date.now()
        };
      }
    }

    return undefined;
  }

  function getDownloadApiUrl(req: express.Request, tokenApiUrl?: string): string {
    const selectedApiUrl =
      tokenApiUrl ??
      (appEnv.ENABLE_DYNAMIC_API_URL ? req.header("x-gitlab-api-url")?.trim() : undefined) ??
      appEnv.GITLAB_API_URL;

    try {
      return gitLabApiUrlPolicy.resolve(selectedApiUrl);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid URL";
      throw new DownloadClientError(`Invalid x-gitlab-api-url header: ${reason}`);
    }
  }

  function parseRequestAuth(req: express.Request): SessionAuth | undefined {
    if (!appEnv.REMOTE_AUTHORIZATION && !appEnv.GITLAB_MCP_OAUTH) {
      return undefined;
    }

    const privateToken = req.header("private-token")?.trim();
    const jobToken = req.header("job-token")?.trim();
    const authorization = req.header("authorization")?.trim();

    const bearerToken = authorization?.toLowerCase().startsWith("bearer ")
      ? authorization.slice(7).trim()
      : undefined;

    const token = privateToken || jobToken || bearerToken;

    let apiUrl: string | undefined;

    if (appEnv.ENABLE_DYNAMIC_API_URL) {
      const dynamicApiUrl = req.header("x-gitlab-api-url")?.trim();
      if (dynamicApiUrl) {
        try {
          apiUrl = gitLabApiUrlPolicy.resolve(dynamicApiUrl);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "invalid URL";
          throw new Error(`Invalid x-gitlab-api-url header: ${reason}`);
        }
      }
    }

    if (!token && !apiUrl) {
      return undefined;
    }

    return {
      token,
      apiUrl,
      header: privateToken
        ? "private-token"
        : jobToken
          ? "job-token"
          : bearerToken
            ? "authorization"
            : undefined,
      updatedAt: Date.now()
    };
  }

  function validateRequestAuth(auth: SessionAuth): Promise<boolean> {
    if (!auth.token || !auth.header) {
      return Promise.resolve(false);
    }

    return gitLabAuthValidator.validate({
      token: auth.token,
      header: auth.header,
      apiUrl: auth.apiUrl ?? appEnv.GITLAB_API_URL
    });
  }

  async function runSessionRequest(
    session: SessionState,
    method: string,
    task: () => Promise<void>
  ): Promise<void> {
    const run = async () => {
      session.activeRequests += 1;
      session.lastAccessAt = Date.now();

      try {
        await task();
      } finally {
        session.activeRequests -= 1;
        session.lastAccessAt = Date.now();
      }
    };

    // A standalone GET stream can stay open until DELETE closes the session.
    // Count it as active without blocking the queue that must process that DELETE.
    if (method === "GET") {
      return run();
    }

    const queued = session.queue.then(run);
    session.queue = queued.catch(() => undefined);
    await queued;
  }

  async function garbageCollectSessions(): Promise<void> {
    const now = Date.now();
    const timeoutMs = appEnv.SESSION_TIMEOUT_SECONDS * 1000;

    for (const [sessionId, session] of sessions) {
      if (session.activeRequests > 0 || session.closed) {
        continue;
      }

      if (now - session.lastAccessAt < timeoutMs) {
        continue;
      }

      await closeSession(sessionId, "idle-timeout");
    }

    for (const [sessionId, session] of sseSessions) {
      if (session.closed) {
        continue;
      }

      if (now - session.lastAccessAt < timeoutMs) {
        continue;
      }

      await closeSseSession(sessionId, "idle-timeout");
    }
  }

  async function discardPendingSessionIfUninitialized(session: SessionState): Promise<void> {
    if (session.closed || session.sessionId || !pendingSessions.has(session)) {
      return;
    }

    session.closed = true;
    pendingSessions.delete(session);

    try {
      await session.transport.close();
    } catch (error) {
      appLogger.warn({ err: error }, "Failed to close uninitialized transport cleanly");
    }

    try {
      await session.server.close();
    } catch (error) {
      appLogger.warn({ err: error }, "Failed to close uninitialized MCP server cleanly");
    }

    appLogger.info("Discarded uninitialized pending session");
  }

  async function closeSession(
    sessionId: string,
    reason: "transport-close" | "idle-timeout" | "shutdown"
  ): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session || session.closed) {
      return;
    }

    session.closed = true;
    sessions.delete(sessionId);

    try {
      await session.transport.close();
    } catch (error) {
      appLogger.warn(
        { err: error, sessionId: sessionLogId(sessionId), reason },
        "Failed to close transport cleanly"
      );
    }

    try {
      await session.server.close();
    } catch (error) {
      appLogger.warn(
        { err: error, sessionId: sessionLogId(sessionId), reason },
        "Failed to close MCP server cleanly"
      );
    }

    appLogger.info({ sessionId: sessionLogId(sessionId), reason }, "MCP session closed");
  }

  async function closeSseSession(
    sessionId: string,
    reason: "client-close" | "connect-error" | "idle-timeout" | "shutdown"
  ): Promise<void> {
    const session = sseSessions.get(sessionId);
    if (!session || session.closed) {
      return;
    }

    session.closed = true;
    sseSessions.delete(sessionId);

    try {
      await session.transport.close();
    } catch (error) {
      appLogger.warn(
        { err: error, sessionId: sessionLogId(sessionId), reason },
        "Failed to close SSE transport cleanly"
      );
    }

    try {
      await session.server.close();
    } catch (error) {
      appLogger.warn(
        { err: error, sessionId: sessionLogId(sessionId), reason },
        "Failed to close SSE MCP server cleanly"
      );
    }

    appLogger.info({ sessionId: sessionLogId(sessionId), reason }, "MCP SSE session closed");
  }

  async function shutdown(
    httpServer: HttpServer,
    gcIntervalHandle: ReturnType<typeof setInterval>
  ): Promise<void> {
    appLogger.info("Shutting down HTTP server");

    clearInterval(gcIntervalHandle);

    const pendingClose = [...sessions.keys()].map((sessionId) =>
      closeSession(sessionId, "shutdown")
    );
    const pendingSseClose = [...sseSessions.keys()].map((sessionId) =>
      closeSseSession(sessionId, "shutdown")
    );
    const pendingInitClose = [...pendingSessions].map((session) =>
      discardPendingSessionIfUninitialized(session)
    );
    await Promise.allSettled([...pendingClose, ...pendingSseClose, ...pendingInitClose]);

    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  return {
    app,
    sessions,
    pendingSessions,
    sseSessions,
    closeSession,
    closeSseSession,
    garbageCollectSessions,
    shutdown
  };
}

function getDownloadResourceFromRequest(req: express.Request): DownloadTokenResource {
  const type = Array.isArray(req.params.type) ? req.params.type[0] : req.params.type;
  if (!type) {
    throw new DownloadClientError("Missing download type");
  }

  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.query)) {
    if (key === "_token") {
      continue;
    }
    const stringValue = getSingleQueryValue(value);
    if (stringValue !== undefined) {
      params[key] = stringValue;
    }
  }

  return { type, params };
}

function buildDownloadGitLabTarget(
  resource: DownloadTokenResource,
  env: AppContext["env"]
): { path: string; expectedPathPrefix: string } {
  const projectId = resource.params.project_id;
  if (!projectId) {
    throw new DownloadClientError("project_id is required");
  }
  assertDownloadProjectAllowed(projectId, env);

  switch (resource.type) {
    case "job-artifacts": {
      const jobId = resource.params.job_id;
      if (!jobId) {
        throw new DownloadClientError("job_id is required");
      }
      const path = `/projects/${encodeGitLabProjectId(projectId)}/jobs/${encodeDownloadSegment(jobId, "job_id")}/artifacts`;
      return { path, expectedPathPrefix: path };
    }

    case "release-asset": {
      const tagName = resource.params.tag_name;
      const directAssetPath = resource.params.direct_asset_path;
      if (!tagName || !directAssetPath) {
        throw new DownloadClientError("tag_name and direct_asset_path are required");
      }
      const expectedPathPrefix = `/projects/${encodeGitLabProjectId(projectId)}/releases/${encodeDownloadSegment(
        tagName,
        "tag_name"
      )}/downloads/`;
      let encodedPath: string;
      try {
        encodedPath = encodeGitLabSlashPath(directAssetPath, "direct_asset_path", {
          allowSingleLeadingSlash: true
        });
      } catch (error) {
        throw new DownloadClientError(error instanceof Error ? error.message : "Invalid path");
      }
      return { path: `${expectedPathPrefix}${encodedPath}`, expectedPathPrefix };
    }

    case "attachment": {
      const secret = resource.params.secret;
      const filename = resource.params.filename;
      if (!secret || !filename) {
        throw new DownloadClientError("secret and filename are required");
      }
      const expectedPathPrefix = `/projects/${encodeGitLabProjectId(projectId)}/uploads/`;
      const path = `${expectedPathPrefix}${encodeDownloadSegment(
        secret,
        "upload secret"
      )}/${encodeDownloadSegment(filename, "filename")}`;
      return { path, expectedPathPrefix };
    }

    default:
      throw new DownloadClientError(`Unknown download type: ${resource.type}`);
  }
}

function assertDownloadProjectAllowed(projectId: string, env: AppContext["env"]): void {
  if (env.GITLAB_ALLOWED_PROJECT_IDS.length === 0) {
    return;
  }

  if (!isGitLabProjectIdentityAllowed(projectId, env.GITLAB_ALLOWED_PROJECT_IDS)) {
    throw new DownloadClientError(`Project '${projectId}' is not allowed`);
  }
}

function toGitLabDownloadHeaders(auth: { token: string; header: GitLabAuthHeader }): HeadersInit {
  const headers = new Headers({ Accept: "application/octet-stream" });
  if (auth.header === "authorization") {
    headers.set("Authorization", `Bearer ${auth.token}`);
  } else if (auth.header === "job-token") {
    headers.set("JOB-TOKEN", auth.token);
  } else {
    headers.set("PRIVATE-TOKEN", auth.token);
  }

  return headers;
}

function copyDownloadResponseHeaders(source: Response, target: express.Response): void {
  for (const header of ["content-type", "content-disposition", "content-length"]) {
    const value = source.headers.get(header);
    if (value) {
      target.setHeader(header, value);
    }
  }
}

function getSingleQueryValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === "string" && value[0].length > 0) {
    return value[0];
  }

  return undefined;
}

function encodeDownloadSegment(value: string, label: string): string {
  try {
    return encodeGitLabPathSegment(value, label);
  } catch (error) {
    throw new DownloadClientError(error instanceof Error ? error.message : "Invalid path");
  }
}

class DownloadClientError extends Error {}

function sendInvalidGitLabAuthResponse(res: express.Response): void {
  res.status(401).json({
    jsonrpc: "2.0",
    error: {
      code: -32018,
      message: "The provided GitLab token was rejected by the configured GitLab API"
    },
    id: null
  });
}

function isDownloadClientError(error: unknown): error is DownloadClientError {
  return error instanceof DownloadClientError;
}

function isClientHeaderValidationError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("Invalid x-gitlab-api-url header:");
}

interface JsonBodyParseError extends Error {
  type?: string;
}

function isJsonBodyParserError(error: unknown): error is JsonBodyParseError {
  return (
    error instanceof Error &&
    "type" in error &&
    ((error as { type?: string }).type === "entity.parse.failed" ||
      (error as { type?: string }).type === "entity.too.large")
  );
}
