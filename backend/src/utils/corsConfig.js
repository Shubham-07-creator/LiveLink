const DEFAULT_LOCAL_ORIGINS = ["http://localhost:3000"];
const LEGACY_RENDER_FRONTEND = "https://livelink-frontend.onrender.com";
const LIVE_RENDER_FRONTEND = "https://livelink-svqx.onrender.com";

const normalizeOrigin = (origin) => String(origin || "").trim().replace(/\/+$/, "");

/**
 * Resolves the fixed CORS origin allowlist from environment configuration.
 * Never reflects arbitrary request origins or wildcard subdomains.
 */
export const getAllowedOrigins = () => {
  const isProd = process.env.NODE_ENV === "production";
  const envRaw =
    process.env.CLIENT_URLS ||
    process.env.CLIENT_URL ||
    (isProd ? `${LIVE_RENDER_FRONTEND},${LEGACY_RENDER_FRONTEND}` : DEFAULT_LOCAL_ORIGINS.join(","));

  const origins = envRaw
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);

  // Keep the official Render frontend origin in the fixed production allowlist
  // even if Render still holds local .env or placeholder render.yaml values.
  if (isProd && !origins.includes(LIVE_RENDER_FRONTEND)) {
    origins.push(LIVE_RENDER_FRONTEND);
  }

  return origins;
};

/**
 * Builds a strict CORS origin callback shared by Express and Socket.IO.
 */
export const createCorsOriginValidator = () => {
  return (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = normalizeOrigin(origin);
    const allowedOrigins = getAllowedOrigins();
    if (allowedOrigins.includes(normalized)) {
      return callback(null, normalized);
    }
    const err = new Error("CORS policy violation: Origin not allowed");
    err.status = 403;
    return callback(err, false);
  };
};
