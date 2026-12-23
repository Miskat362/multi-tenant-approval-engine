function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }

  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index]!;
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value > 255) {
      return null;
    }
    bytes[index] = value;
  }
  return bytes;
}

function parseIpv6Bytes(ip: string): Uint8Array | null {
  if (!ip || ip.includes('%') || ip.includes(' ')) {
    return null;
  }

  let normalized = ip.toLowerCase();
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon === -1) {
      return null;
    }
    const ipv4 = parseIpv4Bytes(normalized.slice(lastColon + 1));
    if (!ipv4) {
      return null;
    }
    const high = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const low = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }

  let groups: string[];
  const doubleColonIndex = normalized.indexOf('::');
  if (doubleColonIndex !== -1) {
    if (normalized.indexOf('::', doubleColonIndex + 2) !== -1) {
      return null;
    }
    const left = normalized.slice(0, doubleColonIndex);
    const right = normalized.slice(doubleColonIndex + 2);
    const leftGroups = left === '' ? [] : left.split(':');
    const rightGroups = right === '' ? [] : right.split(':');
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 1) {
      return null;
    }
    groups = [...leftGroups, ...Array<string>(missing).fill('0'), ...rightGroups];
  } else {
    groups = normalized.split(':');
    if (groups.length !== 8) {
      return null;
    }
  }

  if (groups.length !== 8) {
    return null;
  }

  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = groups[index]!;
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function isPublicIpv4(bytes: Uint8Array): boolean {
  const first = bytes[0]!;
  const second = bytes[1]!;

  if (first === 0 || first === 10 || first === 127) {
    return false;
  }
  if (first === 100 && second >= 64 && second <= 127) {
    return false;
  }
  if (first === 169 && second === 254) {
    return false;
  }
  if (first === 172 && second >= 16 && second <= 31) {
    return false;
  }
  if (first === 192 && second === 168) {
    return false;
  }
  // Multicast (224/4), reserved (240/4), and broadcast (255.255.255.255).
  if (first >= 224) {
    return false;
  }
  return true;
}

function isPublicIpv6(bytes: Uint8Array): boolean {
  const prefixZero = (end: number): boolean => bytes.slice(0, end).every((byte) => byte === 0);
  const embeddedIpv4 = (start: number): boolean => isPublicIpv4(bytes.slice(start, start + 4));

  if (prefixZero(16)) {
    return false;
  }
  // Loopback ::1
  if (prefixZero(15) && bytes[15] === 1) {
    return false;
  }
  // Multicast ff00::/8
  if (bytes[0] === 0xff) {
    return false;
  }
  // Link-local fe80::/10
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) {
    return false;
  }
  // Unique local fc00::/7
  if ((bytes[0]! & 0xfe) === 0xfc) {
    return false;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (prefixZero(10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return embeddedIpv4(12);
  }
  // IPv4-compatible ::/96
  if (prefixZero(12)) {
    return embeddedIpv4(12);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((byte) => byte === 0)
  ) {
    return embeddedIpv4(12);
  }
  // 6to4 2002::/16 embeds an IPv4 address in bits 16-47
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return embeddedIpv4(2);
  }
  // Teredo 2001:0::/32 obfuscates its endpoint address; never treat it as public.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return false;
  }
  return true;
}

export function isIpLiteral(ip: string): boolean {
  return parseIpv4Bytes(ip) !== null || parseIpv6Bytes(ip) !== null;
}

export function isPublicIp(ip: string): boolean {
  if (typeof ip !== 'string' || ip.length === 0) {
    return false;
  }

  if (ip.includes('.')) {
    const ipv4 = parseIpv4Bytes(ip);
    if (ipv4) {
      return isPublicIpv4(ipv4);
    }
  }

  const ipv6 = parseIpv6Bytes(ip);
  if (!ipv6) {
    return false;
  }
  return isPublicIpv6(ipv6);
}
