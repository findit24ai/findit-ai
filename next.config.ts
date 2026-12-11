import type { NextConfig } from "next";

const config: NextConfig = {
  serverExternalPackages: ["better-sqlite3", "sharp"],
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  turbopack: { root: __dirname },
  experimental: { serverActions: { bodySizeLimit: "6mb" } },
};

export default config;
