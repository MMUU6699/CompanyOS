const PATH_MOUNTED_APP_ROUTE = /^\/apps\/[a-f0-9]{16}(?:--[a-z][a-z0-9-]{0,30})?(?:\/|$)/;

/**
 * Kortix Apps already provide their own signed edge, lifecycle page, access
 * exchange, and iframe policy. Keep these URLs on their direct origin. Routing
 * them through a session's generic web forward proxy breaks host-only access
 * cookies and adds one avoidable network hop.
 */
export function isKortixAppUrl(candidate: string): boolean {
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return (
      host === 'apps.kortix.com' ||
      host.endsWith('.apps.kortix.com') ||
      host.endsWith('.apps.localhost') ||
      PATH_MOUNTED_APP_ROUTE.test(url.pathname)
    );
  } catch {
    return false;
  }
}
