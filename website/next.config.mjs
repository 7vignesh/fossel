/** @type {import('next').NextConfig} */
const nextConfig = {
  // Plain files only: no server, so the site can stay on static hosting.
  output: "export",
  // Emit docs/<slug>/index.html, matching the current production URLs.
  trailingSlash: true,
  // The repository root has its own lockfile. Without this, Next.js could pick
  // that directory as the project root.
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
