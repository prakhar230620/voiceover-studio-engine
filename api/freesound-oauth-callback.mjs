export const config = { api: { bodyParser: false } };

import { withNodeHandler } from '../lib/vercel-node.mjs';
import { exchangeFreesoundOAuthCode } from '../lib/stock-media.mjs';

function page(title, message, link, success) {
  const safeTitle = String(title).replace(/[<>&\"]/g, '');
  const safeMessage = String(message).replace(/[<>&\"]/g, '');
  const safeLink = String(link).replace(/[\"<>]/g, '');
  const color = success ? '#62d6a4' : '#ff8396';
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="theme-color" content="#0b1020"><title>' + safeTitle + ' · Voiceover Studio</title>' +
    '<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1020;color:#eef2ff;font:16px system-ui,sans-serif;padding:24px}main{max-width:480px;width:100%;background:#121c31;border:1px solid #263755;border-radius:22px;padding:28px;box-shadow:0 24px 70px #0005}.mark{width:42px;height:42px;display:grid;place-items:center;background:#8068ff;border-radius:12px;font-weight:800;font-size:22px}h1{font-size:24px;margin:22px 0 8px}p{color:#aebbd2;line-height:1.65;margin:0 0 20px}a{display:inline-block;text-decoration:none;background:#8068ff;color:white;font-weight:700;padding:12px 18px;border-radius:12px}.small{margin-top:16px;font-size:12px;color:#7f8da7}</style>' +
    '</head><body><main><div class="mark">V</div><h1 style="color:' + color + '">' + safeTitle + '</h1><p>' + safeMessage + '</p><a href="' + safeLink + '">Return to Voiceover Studio</a><p class="small">You can close this tab after returning to your Stock Library.</p></main></body></html>';
  return new Response(html, { status: success ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" } });
}

async function handler(request) {
  const dashboardUrl = new URL('/', request.url);
  dashboardUrl.hash = 'stock-library';
  if (request.method !== 'GET') return page('Invalid request', 'This OAuth callback accepts a browser redirect only.', dashboardUrl.href, false);
  const url = new URL(request.url);
  if (url.searchParams.get('error')) return page('Authorization not completed', 'Freesound did not grant access. Return to the Stock Library and try Connect Freesound again.', dashboardUrl.href, false);
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  if (!code || !state) return page('Missing authorization details', 'Freesound did not return the authorization code and state. Check the Redirect URL on your Freesound API credential, then try again.', dashboardUrl.href, false);
  try {
    await exchangeFreesoundOAuthCode({ code, state });
    return page('Freesound connected', 'Authorization succeeded. Voiceover Studio encrypted the access and refresh tokens in private storage. The access token will refresh automatically.', dashboardUrl.href, true);
  } catch (error) {
    const message = String(error && error.message || 'Authorization could not be completed.').replace(/<[^>]*>/g, '').slice(0, 220);
    return page('Connection failed', message, dashboardUrl.href, false);
  }
}
export default withNodeHandler(handler);
