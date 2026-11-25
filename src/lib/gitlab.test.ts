import { test } from 'node:test';
import assert from 'node:assert/strict';
import './test-project-env.js';
import { issuesWithEntryLabel } from './gitlab.js';

// The token is resolved per request (readToken). A desk's own, from a .env this
// checkout may not have, must not decide whether the paging logic passes.
process.env.ONESHOT_GITLAB_TOKEN = 'test-token';

const PAGE = 100;
const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ iid: from + i, title: `t${from + i}`, labels: ['Loop'], assignees: [], state: 'opened' }));

test('issuesWithEntryLabel follows the pages until a short one, at the API maximum per page', async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    urls.push(u.search);
    const p = Number(u.searchParams.get('page') ?? '1');
    const body = p === 1 ? page(1, PAGE) : p === 2 ? page(PAGE + 1, 7) : [];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await issuesWithEntryLabel();
    assert.equal(res.ok, true);
    assert.equal(res.data?.length, PAGE + 7);
    assert.equal(res.data?.at(-1)?.iid, PAGE + 7);
    assert.equal(urls.length, 2);
    for (const q of urls) assert.match(q, /per_page=100/);
    assert.match(urls[0] ?? "", /page=1/);
    assert.match(urls[1] ?? "", /page=2/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('issuesWithEntryLabel reports a failed later page as the failure, not as a short list', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const p = Number(new URL(String(input)).searchParams.get('page') ?? '1');
    return p === 1 ? new Response(JSON.stringify(page(1, PAGE)), { status: 200 }) : new Response('down', { status: 502 });
  }) as typeof fetch;
  try {
    const res = await issuesWithEntryLabel();
    assert.equal(res.ok, false);
    assert.equal(res.data, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});
