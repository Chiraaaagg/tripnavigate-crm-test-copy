import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  // `next dev` only trusts localhost by default; this project serves (and its
  // invitation links point) at 127.0.0.1:3000. Without this the dev HMR socket
  // is refused and client components never hydrate. Development only.
  allowedDevOrigins: ['127.0.0.1'],
  // Phone search (phone-search-contract.md section 10, U6): `next dev` logs each
  // Server Function call with its arguments by default, which would print a
  // searched mobile number to the terminal. Production does not log them.
  // Option checked in the Next 16.3.8 docs (next-config-js/logging.md) and
  // types (LoggingConfig.serverFunctions).
  logging: { serverFunctions: false },
  // B1.2 online PDF maker (switched off unless PDF_RENDER_ONLINE=on): the
  // serverless Chromium binary is loaded at run time, so the build trace must
  // include it for the render worker route only.
  outputFileTracingIncludes: {
    '/api/integrations/render/worker': ['./node_modules/@sparticuz/chromium/bin/**/*'],
  },
  experimental: {
    // Booking proof uploads (EVIDENCE_MAX_BYTES = 4 MiB) go through a server
    // action and the proxy. Kept under the hosted function request-body cap.
    serverActions: { bodySizeLimit: '5mb' },
    proxyClientMaxBodySize: '5mb',
  },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      // Authenticated pages must never be cached by shared caches.
      { source: '/app/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      // Accounts phase 3 (8.4): the service worker is never cached and may only run its own code.
      {
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
