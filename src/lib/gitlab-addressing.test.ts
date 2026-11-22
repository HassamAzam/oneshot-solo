/**
 * Addressing the project by path, and falling back to its numeric id only when
 * the path form is proven unroutable (gitlab.arbisoft.com decodes the escaped
 * slash, so `/projects/group%2Fproject` matches no route and answers
 * `{"error":"404 Not Found"}`; a routed-but-absent resource answers
 * `{"message":"404 ... Not Found"}` and must NOT trigger the fallback).
 *
 * Runs against a stubbed fetch, IN ORDER: the module remembers its addressing
 * for the life of the process, so every case that needs the path form comes
 * before the one that flips it.
 */
import './test-project-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getIssue } from './gitlab.js';

process.env.ONESHOT_GITLAB_TOKEN = 'test-token';

const API = 'https://gitlab.example.com/api/v4';
const PATH_SEG = 'acme%2Ferp';
const ID = 304;

const calls: string[] = [];
let answer: (url: string) => Response = () => { throw new Error('no stub'); };
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  calls.push(url);
  return answer(url);
}) as typeof fetch;

const routeMissing = (): Response => new Response(JSON.stringify({ error: '404 Not Found' }), { status: 404 });
const resourceMissing = (what: string): Response => new Response(JSON.stringify({ message: `404 ${what} Not Found` }), { status: 404 });
const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

test('a healthy instance is addressed by path, with no extra call', async () => {
  answer = () => ok({ iid: 5, title: 'fine' });
  calls.length = 0;
  const res = await getIssue(5);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [`${API}/projects/${PATH_SEG}/issues/5`]);
});

test('an issue that is simply absent stays absent, in one call', async () => {
  answer = () => resourceMissing('Issue');
  calls.length = 0;
  const res = await getIssue(4242);
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'notfound');
  assert.deepEqual(calls, [`${API}/projects/${PATH_SEG}/issues/4242`]);
});

test('a near-match project is refused, and the path form is kept', async () => {
  answer = (url) => url.includes('/projects?search=')
    ? ok([{ id: 11, path_with_namespace: 'other/erp' }, { id: 12, path_with_namespace: 'acme/erp-ci-templates' }, { id: 13, path_with_namespace: 'ACME/ERP' }])
    : routeMissing();
  calls.length = 0;
  const res = await getIssue(7);
  assert.equal(res.ok, false);
  assert.equal(calls.length, 2, 'the attempt and the search, and no retry');
  assert.ok(calls[1]?.includes('/projects?search=erp'));
  assert.ok(calls[0]?.includes(PATH_SEG));
});

test('a search that fails leaves the original failure and the path form', async () => {
  answer = (url) => (url.includes('/projects?search=') ? new Response('{}', { status: 500 }) : routeMissing());
  calls.length = 0;
  const res = await getIssue(8);
  assert.equal(res.ok, false);
  assert.equal(res.kind, 'notfound');
  assert.equal(calls.length, 2);
});

test('an unroutable path is re-addressed by the exactly-matching id, once', async () => {
  answer = (url) => {
    if (url.includes('/projects?search=')) return ok([{ id: 99, path_with_namespace: 'other/erp' }, { id: ID, path_with_namespace: 'acme/erp' }]);
    if (url.includes(`/projects/${ID}/`)) return ok({ iid: 9, title: 'reached by id' });
    return routeMissing();
  };
  calls.length = 0;
  const res = await getIssue(9);
  assert.equal(res.ok, true);
  assert.equal(res.data?.title, 'reached by id');
  assert.deepEqual(calls, [
    `${API}/projects/${PATH_SEG}/issues/9`,
    `${API}/projects?search=erp&simple=true&membership=true&per_page=100`,
    `${API}/projects/${ID}/issues/9`,
  ]);
});

test('once re-addressed, later calls go straight to the id', async () => {
  answer = () => ok({ iid: 10, title: 'direct' });
  calls.length = 0;
  const res = await getIssue(10);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [`${API}/projects/${ID}/issues/10`]);
});
