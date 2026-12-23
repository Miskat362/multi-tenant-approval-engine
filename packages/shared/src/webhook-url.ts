import { isIpLiteral, isPublicIp } from './webhook-ip';

export const REDACTED_WEBHOOK_SECRET = '[REDACTED]';

export interface WebhookUrlValidationOptions {
  allowPrivate?: boolean;
  allowHttp?: boolean;
}

function extractHostname(url: URL): string {
  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  return hostname;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  );
}

export function getWebhookUrlValidationError(
  raw: string,
  options: WebhookUrlValidationOptions = {},
): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Webhook URL must be a valid URL';
  }

  if (url.protocol === 'http:') {
    if (!options.allowHttp) {
      return 'Webhook URL must use https';
    }
  } else if (url.protocol !== 'https:') {
    return 'Webhook URL must use https';
  }

  if (url.username || url.password) {
    return 'Webhook URL must not contain credentials';
  }
  if (url.hash !== '' || raw.includes('#')) {
    return 'Webhook URL must not contain a fragment';
  }

  const hostname = extractHostname(url);
  if (!hostname) {
    return 'Webhook URL must include a hostname';
  }

  if (!options.allowPrivate) {
    if (isBlockedHostname(hostname)) {
      return 'Webhook URL must not target localhost or internal hostnames';
    }
    if (isIpLiteral(hostname) && !isPublicIp(hostname)) {
      return 'Webhook URL host must be a public IP address';
    }
  }

  return null;
}
