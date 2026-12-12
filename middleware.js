/**
 * Vercel Edge Middleware Entrypoint
 * Runs only on primary content routes and passes requests through without self-fetching.
 */
import { handleBotDetection } from './sniffer-core.js';

export const config = {
  // Narrowly target only the HTML entrypoint and GEO knowledge file.
  // Excludes all static assets (_next, assets, .js, .css, images, fonts, .xml, .json, .mp4, etc.),
  // /api/* functions, and scanner 404 paths from Edge Middleware invocations.
  matcher: ['/', '/llms.txt'],
};

function next() {
  return new Response(null, {
    status: 200,
    headers: { 'x-middleware-next': '1' },
  });
}

export default async function middleware(request, event) {
  return handleBotDetection(
    request,
    typeof process !== 'undefined' ? process.env : {},
    event && typeof event.waitUntil === 'function' ? event.waitUntil.bind(event) : null,
    () => next()
  );
}

