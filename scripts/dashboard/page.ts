/**
 * The sign-in page. The index and run pages render themselves in serve.ts and
 * report.ts; this is the one page a person sees before they are anyone, so it
 * carries the same top bar they will see after — Jam, host and port — and
 * nothing else from the dashboard.
 */
import { TOPBAR_STYLE, currentTopBar } from '../../src/lib/dashboardid.js';

export const esc = (s: unknown): string => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LOGIN_STYLE = `
  :root { color-scheme: light dark }
  body { font: 14px/1.5 ui-sans-serif,-apple-system,system-ui,sans-serif; margin: 0; padding: 2rem 1rem;
         background: Canvas; color: CanvasText }
  .login { max-width: 22rem; margin: 10vh auto 0; border: 1px solid color-mix(in srgb, CanvasText 15%, transparent);
           border-radius: 12px; padding: 1.5rem }
  .login h1 { font-size: 1.15rem; margin: 0 0 1rem }
  .login label { display: block; font-size: .8rem; opacity: .7; margin: .75rem 0 .25rem }
  .login input { width: 100%; box-sizing: border-box; font: inherit; color: inherit; padding: .5rem .6rem; border-radius: 8px;
                 border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); background: Canvas }
  .login button { width: 100%; margin-top: 1.25rem; font: inherit; font-weight: 600; padding: .55rem; border: 0;
                  border-radius: 8px; background: var(--accent); color: Canvas; cursor: pointer }
  .login .err { color: #dc2626; font-size: .85rem; margin: 0 0 .5rem }
  .login .dim { font-size: .78rem; opacity: .6; margin: 1rem 0 0 }${TOPBAR_STYLE}`;

export function loginPage(next: string, error = '', username = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Oneshot Solo sign in</title><style>${LOGIN_STYLE}</style></head>
<body>${currentTopBar()}<form class="login" method="post" action="/login">
<h1>Oneshot Solo</h1>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<input type="hidden" name="next" value="${esc(next)}">
<label for="username">Username</label>
<input id="username" name="username" autocomplete="username" autocapitalize="none" required value="${esc(username)}"${username ? '' : ' autofocus'}>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required${username ? ' autofocus' : ''}>
<button type="submit">Sign in</button>
<p class="dim">No account? Ask whoever runs this server to add you.</p>
</form></body></html>`;
}
