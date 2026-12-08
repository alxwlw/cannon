// GitHub side of the cannon-plan action: the pull request of the event and the one comment the action keeps
// up to date. REST only, with an injected `fetch`, so tests need no network.

const PAGE_SIZE = 100;

/** The pull request of the event, or null. A deleted head repository counts as a fork. */
export function prContext(event, repository) {
	const pr = event?.pull_request;
	if (!pr) return null;
	return { issue: pr.number, fromFork: pr.head?.repo?.full_name !== repository };
}

async function api({ fetch, apiUrl, token, method, path, payload }) {
	const response = await fetch(`${apiUrl}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'Content-Type': 'application/json',
		},
		body: payload === undefined ? undefined : JSON.stringify(payload),
	});
	if (!response.ok) {
		throw new Error(
			`GitHub API ${method} ${path}: ${response.status} ${response.statusText || (await response.text())}`,
		);
	}
	return response.json();
}

/** Finds the first comment that starts with `marker` and updates it, or creates one. */
export async function upsertComment({ fetch, apiUrl, token, repository, issue, marker, body }) {
	const call = (method, path, payload) => api({ fetch, apiUrl, token, method, path, payload });
	const listPath = `/repos/${repository}/issues/${issue}/comments`;

	let existing;
	for (let page = 1; !existing; page++) {
		const comments = await call('GET', `${listPath}?per_page=${PAGE_SIZE}&page=${page}`);
		existing = comments.find((c) => typeof c.body === 'string' && c.body.startsWith(marker));
		if (comments.length < PAGE_SIZE) break;
	}

	if (existing) {
		const updated = await call('PATCH', `/repos/${repository}/issues/comments/${existing.id}`, {
			body,
		});
		return { action: 'updated', id: updated.id, url: updated.html_url };
	}
	const createdComment = await call('POST', listPath, { body });
	return { action: 'created', id: createdComment.id, url: createdComment.html_url };
}
