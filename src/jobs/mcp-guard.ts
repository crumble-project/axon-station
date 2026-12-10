export type McpServerInput = {
  name: string;
  url: string;
  token?: string | undefined;
};

export type TrustedMcpServer = {
  name: string;
  url: string;
  token?: string | undefined;
};

export type RejectedMcpServer = {
  name: string;
  url: string;
  reason: string;
};

export type FilteredMcpServers = {
  trusted: Array<TrustedMcpServer>;
  rejected: Array<RejectedMcpServer>;
};

export function normalizeMcpUrl(rawUrl: string): string | null {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl !== rawUrl.trim() ||
    /[\r\n\t#]/.test(rawUrl)
  ) {
    return null;
  }

  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd <= 0) {
    return null;
  }

  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const slashIndex = afterScheme.indexOf("/");
  const queryIndex = afterScheme.indexOf("?");
  const authorityEnd =
    slashIndex === -1
      ? queryIndex
      : queryIndex === -1
        ? slashIndex
        : Math.min(slashIndex, queryIndex);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);

  if (authority.includes("@") || authority.includes("\\")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.origin === "null" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }

  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

export function sanitizeMcpToolPrefix(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9_]/g, "_");
}

export function trustedMcpUrlSet(
  trustedUrls: ReadonlyArray<string>,
): Set<string> {
  const allowed = new Set<string>();
  for (const url of trustedUrls) {
    const normalized = normalizeMcpUrl(url);
    if (normalized !== null) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

export function isTrustedMcpUrl(
  rawUrl: string,
  trustedUrls: ReadonlyArray<string> | ReadonlySet<string>,
): boolean {
  const normalized = normalizeMcpUrl(rawUrl);
  if (normalized === null) {
    return false;
  }
  const allowed =
    "has" in trustedUrls ? trustedUrls : trustedMcpUrlSet(trustedUrls);
  return allowed.has(normalized);
}

export function filterTrustedMcpServers(
  servers: ReadonlyArray<McpServerInput>,
  trustedUrls: ReadonlyArray<string>,
): FilteredMcpServers {
  const allowed = trustedMcpUrlSet(trustedUrls);
  const seenPrefixes = new Set<string>();
  const trusted: Array<TrustedMcpServer> = [];
  const rejected: Array<RejectedMcpServer> = [];

  for (const server of servers) {
    if (!server.name.trim()) {
      rejected.push({
        name: server.name,
        url: server.url,
        reason: "MCP server name must not be empty",
      });
      continue;
    }

    if (server.token !== undefined && /[\r\n]/.test(server.token)) {
      rejected.push({
        name: server.name,
        url: server.url,
        reason: "MCP server token contains a line break",
      });
      continue;
    }

    const normalizedUrl = normalizeMcpUrl(server.url);
    if (normalizedUrl === null) {
      rejected.push({
        name: server.name,
        url: server.url,
        reason: "MCP server URL must be http or https without userinfo",
      });
      continue;
    }

    if (!allowed.has(normalizedUrl)) {
      rejected.push({
        name: server.name,
        url: server.url,
        reason: "MCP server URL is not in the account's trusted allowlist",
      });
      continue;
    }

    const prefix = sanitizeMcpToolPrefix(server.name);
    if (seenPrefixes.has(prefix)) {
      rejected.push({
        name: server.name,
        url: server.url,
        reason: "Duplicate sanitized MCP server name",
      });
      continue;
    }
    seenPrefixes.add(prefix);

    trusted.push({
      name: server.name,
      url: normalizedUrl,
      ...(server.token !== undefined &&
        server.token !== "" && { token: server.token }),
    });
  }

  return { trusted, rejected };
}
