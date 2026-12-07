import { APP_EDGE_HEADERS, edgeSecret as sharedEdgeSecret, edgeSignature, verifyEdgeSignedRequest } from '../shared/edge-signature';
import { appsLocalMode, appsPathRoutingOrigin, resolveAppHost, resolveAppPath, type ResolvedAppHost } from './hostnames';
const EDGE_HOST_HEADER = APP_EDGE_HEADERS.host;

export interface ResolvedAppRequest extends ResolvedAppHost {
  publicHost: string;
  /** Non-empty mount prefix (`/apps/<routeKey>`) when served via path routing, else `''`. */
  basePath: string;
  /** Path relative to the App root, always starting with `/`. */
  appPathname: string;
  /** True when a path-mounted request hit `/apps/<routeKey>` without a trailing `/`. */
  needsTrailingSlash: boolean;
  /** True when matched via `/apps/<routeKey>` on the API's own HTTPS origin. */
  pathRouted: boolean;
}

/**
 * Direct-edge mode: no Cloudflare Apps Worker fronts this deployment, so the
 * operator's own reverse proxy is the trust boundary and requests arrive
 * unsigned. See verifyAppEdgeRequest.
 */
function appDirectEdgeMode(): boolean {
  return process.env.KORTIX_APPS_ALLOW_DIRECT_EDGE === 'true';
}

/**
 * The public hostname a request targets.
 *
 * `x-kortix-app-host` is an EDGE-SIGNED field: the Apps Worker sets it and the
 * HMAC verifyAppEdgeRequest checks covers it, which is what binds the header to
 * a real edge. It is therefore only trustworthy where that signature is also
 * verified.
 *
 * In direct-edge mode nothing verifies a signature, so trusting the header
 * would let ANY caller who can reach the public API origin name any App —
 * `x-kortix-app-host: <env>-<slug>-<route-key>.apps.<domain>` — and have the
 * API proxy them into it, past the App's own access policy. There, only the
 * real Host header decides which App (if any) a request is for.
 */
export function edgePublicHost(request: Request, url: URL): string {
  const claimedHost = appDirectEdgeMode() ? null : request.headers.get(EDGE_HOST_HEADER);
  const realHost = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!claimedHost) return realHost;
  const claimed = claimedHost.toLowerCase().replace(/\.$/, '');
  // No edge fronts `*.apps.localhost`, and verifyAppEdgeRequest skips the
  // signature for a local App. So a local App host is only ever the real Host:
  // a claimed one would route any caller into App dispatch unsigned.
  return resolveAppHost(claimed)?.local ? realHost : claimed;
}

export function resolveAppRequest(request: Request, url: URL): ResolvedAppRequest | null {
  const publicHost = edgePublicHost(request, url);
  const matched = resolveAppHost(publicHost);
  if (matched) {
    return {
      ...matched,
      publicHost,
      basePath: '',
      appPathname: url.pathname,
      needsTrailingSlash: false,
      pathRouted: false,
    };
  }
  const pathMatched = resolveAppPath(url);
  if (!pathMatched) return null;
  return {
    routeKey: pathMatched.routeKey,
    local: pathMatched.local,
    service: pathMatched.service,
    publicHost: url.hostname.toLowerCase().replace(/\.$/, ''),
    basePath: pathMatched.basePath,
    appPathname: pathMatched.appPathname,
    needsTrailingSlash: pathMatched.needsTrailingSlash,
    pathRouted: true,
  };
}

function edgeSecret(): string {
  return sharedEdgeSecret(process.env.KORTIX_APPS_EDGE_SECRET);
}

export function appEdgeSignature(
  timestamp: string,
  host: string,
  method: string,
  pathAndQuery: string,
  secret = edgeSecret(),
): string {
  return edgeSignature(timestamp, host, method, pathAndQuery, secret.split(',')[0]!.trim());
}

export function verifyAppEdgeRequest(
  request: Request,
  url: URL,
  local: boolean,
  publicHost = url.hostname,
  pathRouted = false,
): boolean {
  // Path-mounted Apps arrive directly on this deployment's own HTTPS origin
  // (e.g. single-host Railway service without a Cloudflare Apps Worker). Only
  // requests whose real URL host matches `appsPathRoutingOrigin()` are accepted.
  if (pathRouted) {
    const origin = appsPathRoutingOrigin();
    if (!origin) return false;
    return url.hostname.toLowerCase().replace(/\.$/, '') === new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
  }
  // Only a deployment that hands out local App URLs serves them unsigned: a
  // deployed API must not honour a forged `Host: *.apps.localhost` either.
  if (local && appsLocalMode() && (process.env.KORTIX_APPS_ALLOW_LOCAL_EDGE !== 'false')) return true;
  // Unsigned by design — the operator's reverse proxy is the trust boundary.
  // resolveAppRequest refuses the caller-supplied host header in this mode, so
  // the App being served is the one the real Host header names.
  if (appDirectEdgeMode()) return true;
  return verifyEdgeSignedRequest(request, url, {
    headers: APP_EDGE_HEADERS,
    secret: edgeSecret(),
    publicHost,
  });
}
