// Works out the visitor's address from X-Forwarded-For without believing what the visitor wrote.
// Each proxy in front of the server adds the address it saw to the END of the list, so the visitor can only fake entries at
// the start. TRUSTED_PROXY_HOPS is how many proxies sit in front: 1 for Render alone, 2 once Cloudflare is in front of Render.
export function forwardedAddress(req, hops = Number(process.env.TRUSTED_PROXY_HOPS || 1)) {
  const parts = String(req.headers["x-forwarded-for"] || "").split(",").map(part => part.trim()).filter(Boolean);
  if (!parts.length) return "";
  const count = Math.max(1, Math.floor(hops) || 1);
  return parts[Math.max(0, parts.length - count)];
}
