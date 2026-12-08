import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prContext, upsertComment } from './github.mjs';

/** A fetch that records each request and answers from a queue of `{ status, json }`. */
function fakeFetch(queue) {
	const calls = [];
	const fetch = async (url, init = {}) => {
		calls.push({ method: init.method ?? 'GET', url, headers: init.headers, body: init.body });
		const next = queue.shift();
		assert.ok(next, `unexpected request ${init.method ?? 'GET'} ${url}`);
		return {
			ok: next.status >= 200 && next.status < 300,
			status: next.status,
			statusText: next.statusText ?? '',
			json: async () => next.json,
			text: async () => JSON.stringify(next.json),
		};
	};
	return { fetch, calls };
}

const marker = '<!-- cannon-plan:p@1 -->';
const base = { apiUrl: 'https://api.test', token: 't', repository: 'o/r', issue: 7, marker };

test('prContext: null outside a pull request', () => {
	assert.equal(prContext({}, 'o/r'), null);
});

test('prContext: a branch of the same repository is not a fork; another or a deleted head repository is', () => {
	const event = (head) => ({ pull_request: { number: 9, head } });
	assert.deepEqual(prContext(event({ repo: { full_name: 'o/r' } }), 'o/r'), {
		issue: 9,
		fromFork: false,
	});
	assert.deepEqual(prContext(event({ repo: { full_name: 'x/r' } }), 'o/r'), {
		issue: 9,
		fromFork: true,
	});
	assert.deepEqual(prContext(event({ repo: null }), 'o/r'), { issue: 9, fromFork: true });
});

test('upsertComment: creates when no comment has the marker', async () => {
	const { fetch, calls } = fakeFetch([
		{ status: 200, json: [] },
		{ status: 201, json: { id: 5, html_url: 'https://gh.test/c/5' } },
	]);
	const result = await upsertComment({ ...base, fetch, body: `${marker}\nnew` });
	assert.deepEqual(result, { action: 'created', id: 5, url: 'https://gh.test/c/5' });
	assert.equal(calls.length, 2);
	const post = calls[1];
	assert.equal(post.method, 'POST');
	assert.equal(post.url, 'https://api.test/repos/o/r/issues/7/comments');
	assert.equal(JSON.parse(post.body).body, `${marker}\nnew`);
	assert.equal(post.headers.Authorization, 'Bearer t');
	assert.equal(post.headers.Accept, 'application/vnd.github+json');
	assert.equal(post.headers['X-GitHub-Api-Version'], '2022-11-28');
	assert.equal(post.headers['Content-Type'], 'application/json');
	assert.equal(calls[0].url, 'https://api.test/repos/o/r/issues/7/comments?per_page=100&page=1');
});

test('upsertComment: updates the comment that starts with the marker, found on the second page', async () => {
	const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 100, body: `other ${i}` }));
	const { fetch, calls } = fakeFetch([
		{ status: 200, json: page1 },
		{ status: 200, json: [{ id: 42, body: `${marker}\nold` }] },
		{ status: 200, json: { id: 42, html_url: 'https://gh.test/c/42' } },
	]);
	const result = await upsertComment({ ...base, fetch, body: `${marker}\nnew` });
	assert.deepEqual(result, { action: 'updated', id: 42, url: 'https://gh.test/c/42' });
	assert.equal(calls.length, 3);
	assert.equal(calls[1].url, 'https://api.test/repos/o/r/issues/7/comments?per_page=100&page=2');
	assert.equal(calls[2].method, 'PATCH');
	assert.equal(calls[2].url, 'https://api.test/repos/o/r/issues/comments/42');
	assert.equal(JSON.parse(calls[2].body).body, `${marker}\nnew`);
});

test('upsertComment: a marker inside another comment does not match', async () => {
	const { fetch, calls } = fakeFetch([
		{ status: 200, json: [{ id: 1, body: `quote: ${marker}` }] },
		{ status: 201, json: { id: 2, html_url: 'u' } },
	]);
	const result = await upsertComment({ ...base, fetch, body: `${marker}\nnew` });
	assert.equal(result.action, 'created');
	assert.equal(calls[1].method, 'POST');
});

test('upsertComment: the marker of another package does not match', async () => {
	const { fetch, calls } = fakeFetch([
		{ status: 200, json: [{ id: 1, body: '<!-- cannon-plan:other@1 -->\nold' }] },
		{ status: 201, json: { id: 2, html_url: 'u' } },
	]);
	const result = await upsertComment({ ...base, fetch, body: `${marker}\nnew` });
	assert.equal(result.action, 'created');
	assert.equal(calls[1].method, 'POST');
});

test('upsertComment: an HTTP error throws with the method, the path and the status', async () => {
	const { fetch } = fakeFetch([{ status: 403, statusText: 'Forbidden', json: { message: 'no' } }]);
	await assert.rejects(
		upsertComment({ ...base, fetch, body: marker }),
		/GitHub API GET \/repos\/o\/r\/issues\/7\/comments.*403/,
	);
});
