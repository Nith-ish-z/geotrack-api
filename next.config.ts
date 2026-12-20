import type { NextConfig } from "next";

// API-only server: every route reads the request, so nothing is prerendered.
const nextConfig: NextConfig = {
  // `pg` loads its (optional) native client at runtime; keep it out of the
  // server bundle so Turbopack doesn't try to trace it.
  serverExternalPackages: ["pg"],
};

export default nextConfig;
