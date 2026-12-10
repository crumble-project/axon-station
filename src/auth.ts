import { createHash, timingSafeEqual } from "node:crypto";

export type Owner = "cli" | "crumble";
const digest = (s: string) => createHash("sha256").update(s).digest();
export function authenticate(
  request: Request,
  tokens: Partial<Record<Owner, string>>,
) {
  const match = /^Bearer ([^\s,]+)$/i.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match?.[1]) {
    return undefined;
  }
  const candidate = digest(match[1]);
  for (const owner of ["cli", "crumble"] as const) {
    const token = tokens[owner];
    if (token && timingSafeEqual(candidate, digest(token))) {
      return owner;
    }
  }
  return undefined;
}
