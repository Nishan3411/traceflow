import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  output: "export",
  // Keep Next from writing instruction files into the repository.
  agentRules: false,
  experimental: { agentUpgrade: false },
  trailingSlash: true,
  reactStrictMode: true,
  // The waterfall, the critical path and the colours come from the app, in ../web. Both must share one copy of React and of three.
  turbopack: {
    root: path.join(import.meta.dirname, ".."),
    // Paths of an alias start at this folder. three is a module, so its file is named.
    resolveAlias: {
      ...Object.fromEntries(["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime", "next/link", "next/navigation"].map((m) => [m, `./node_modules/${m}`])),
      three: "./node_modules/three/build/three.module.js",
    },
  },
  // Set SITE_BASE=/traceflow when the site is served from a sub-path, as on GitHub Pages.
  basePath: process.env.SITE_BASE ?? "",
  env: { NEXT_PUBLIC_BASE: process.env.SITE_BASE ?? "" },
};

export default config;
