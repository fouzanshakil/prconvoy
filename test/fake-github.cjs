// A pretend GitHub on this computer, with two accounts. It answers only what PRConvoy asks, and keeps its state in memory.
const http = require('node:http');

const USERS = { ana: 101, 'ana-studio': 102, sam: 103 };
const TOKENS = { ana: 'fake-token-ana', 'ana-studio': 'fake-token-studio' };

exports.TOKENS = TOKENS;
exports.startFakeGitHub = async function startFakeGitHub() {
  const gh = {
    url: '', calls: [], pulls: [], failCreate: new Set(), maxNodes: 10, onMerge: undefined,
    repos: {
      'ana/blog': { private: false, access: { ana: 'ADMIN' }, branches: ['main'] },
      'ana-studio/shop': { private: true, access: { 'ana-studio': 'ADMIN' }, branches: ['main'] },
    },
    addPull(p) {
      const n = 1 + Math.max(0, ...gh.pulls.filter((x) => x.repo === p.repo).map((x) => x.number));
      const pull = { number: n, title: `Pull ${n}`, body: '', author: 'sam', base: 'main', head: `branch-${n}`, oid: String(n).repeat(40).slice(0, 40), state: 'OPEN', draft: false, requested: [], reviewDecision: null, mergeState: 'CLEAN', mergeable: 'MERGEABLE', reviews: [], comments: [], ...p };
      gh.pulls.push(pull);
      return pull;
    },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
  const canSee = (repo, login) => repo && (!repo.private || repo.access[login]);
  const urlOf = (p) => `https://github.com/${p.repo}/pull/${p.number}`;
  const node = (p, login) => {
    const mine = p.reviews.filter((r) => r.login === login).pop();
    return {
      id: `PR_${p.repo}_${p.number}`, number: p.number, title: p.title, url: urlOf(p), isDraft: p.draft, state: p.state, body: p.body,
      author: { login: p.author, databaseId: USERS[p.author] }, baseRefName: p.base, headRefName: p.head, headRefOid: p.oid, baseRefOid: 'b'.repeat(40),
      headRepositoryOwner: { login: p.repo.split('/')[0] }, mergeable: p.mergeable, mergeStateStatus: p.mergeState, reviewDecision: p.reviewDecision, updatedAt: `2026-12-25T10:00:0${p.number}Z`,
      additions: 1, deletions: 1, changedFiles: 1, isMergeQueueEnabled: false, viewerLatestReview: mine ? { state: mine.state, commit: { oid: mine.oid } } : null,
      repository: { nameWithOwner: p.repo, viewerPermission: gh.repos[p.repo].access[login] ?? 'READ', mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false, viewerDefaultMergeMethod: 'SQUASH' },
      comments: { totalCount: p.comments.length, nodes: p.comments.map((c) => ({ author: { login: c.login }, body: c.body, createdAt: '2026-12-25T10:00:00Z', url: urlOf(p) })) },
      reviews: { totalCount: p.reviews.length, nodes: p.reviews.map((r) => ({ author: { login: r.login }, state: r.state, body: '', submittedAt: '2026-12-25T10:00:00Z', url: urlOf(p) })) },
      createdAt: '2026-12-25T09:00:00Z',
      history: { totalCount: 1, nodes: [{ commit: { oid: p.oid, messageHeadline: p.title, messageBody: '', committedDate: '2026-12-25T09:00:00Z', url: urlOf(p), author: { name: p.author, user: { login: p.author } }, statusCheckRollup: { state: 'SUCCESS' } } }] },
      reviewThreads: { totalCount: 0, nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true, detailsUrl: 'https://github.com/checks/1' }] } } } }] },
    };
  };

  function graphql(login, { query, variables: v }) {
    if (query.includes('search(')) {
      const repos = [...v.q.matchAll(/repo:(\S+)/g)].map((m) => m[1].toLowerCase());
      const hit = (p) => (repos.length ? repos.includes(p.repo.toLowerCase())
        : v.q.includes('review-requested') ? p.requested.includes(login) : v.q.includes('author:') ? p.author === login : v.q.includes('reviewed-by') ? p.reviews.some((r) => r.login === login) : false);
      const nodes = gh.pulls.filter((p) => p.state === 'OPEN' && canSee(gh.repos[p.repo], login) && hit(p)).map((p) => node(p, login));
      return { search: { issueCount: nodes.length, nodes: nodes.map(({ id }) => ({ id })) } };
    }
    if (query.includes('nodes(ids')) {
      const all = gh.pulls.filter((p) => canSee(gh.repos[p.repo], login)).map((p) => node(p, login));
      return { nodes: v.ids.map((id) => all.find((n) => n.id === id) ?? null) };
    }
    if (query.includes('base:repository')) {
      const base = `${v.bo}/${v.bn}`, head = gh.repos[`${v.ho}/${v.hn}`];
      if (!canSee(gh.repos[base], login) || !canSee(head, login)) return { base: null, head: null };
      const of = (f) => ({ nodes: gh.pulls.filter((p) => p.repo === base && f(p)).map((p) => node(p, login)) });
      const out = { base: { isPrivate: gh.repos[base].private, defaultBranchRef: { name: 'main' }, recent: of((p) => p.state === 'OPEN') }, head: { id: 'R' } };
      for (let i = 0; `h${i}` in v; i++) { out.base[`p${i}`] = of((p) => p.head === v[`h${i}`] && p.state !== 'CLOSED'); out.head[`b${i}`] = head.branches.includes(v[`h${i}`]) ? { name: v[`h${i}`] } : null; }
      return out;
    }
    const repo = `${v.owner}/${v.name}`, p = gh.pulls.find((x) => x.repo === repo && x.number === v.number);
    return { repository: canSee(gh.repos[repo], login) ? { pullRequest: p ? node(p, login) : null } : null };
  }

  function rest(login, method, path, body) {
    if (path === '/user') return [200, { id: USERS[login], login }];
    const m = /^\/repos\/([^/]+\/[^/?]+)(\/.*)?$/.exec(path);
    const repo = m && gh.repos[m[1]], rest = m?.[2] ?? '';
    if (!canSee(repo, login)) return [404, { message: 'Not Found' }];
    if (!rest) return [200, { private: repo.private, default_branch: 'main', permissions: { push: ['ADMIN', 'WRITE'].includes(repo.access[login]) } }];
    if (rest.startsWith('/compare/')) return [200, { merge_base_commit: { sha: 'b'.repeat(40) } }];
    if (rest.startsWith('/contents/')) return [200, `${rest.includes('b'.repeat(40)) ? 'old' : 'new'} text\n`];
    if (method === 'POST' && rest === '/pulls') {
      if (gh.failCreate.has(body.head)) return [422, { message: 'Validation Failed', errors: [{ message: `No commits between ${body.base} and ${body.head}` }] }];
      const p = gh.addPull({ repo: m[1], title: body.title, body: body.body, author: login, base: body.base, head: body.head, draft: body.draft });
      return [201, { number: p.number, html_url: urlOf(p) }];
    }
    const n = Number(/^\/(?:pulls|issues)\/(\d+)/.exec(rest)?.[1]);
    const p = gh.pulls.find((x) => x.repo === m[1] && x.number === n);
    if (!p) return [404, { message: 'Not Found' }];
    if (rest.includes('/files')) return [200, [{ filename: 'readme.md', status: 'modified', additions: 1, deletions: 1, changes: 2, patch: '@@' }]];
    if (rest.endsWith('/reviews')) {
      if (p.author === login) return [422, { message: 'Can not approve your own pull request' }];
      p.reviews.push({ login, state: body.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED', oid: body.commit_id });
      p.requested = p.requested.filter((x) => x !== login);
      if (body.event === 'APPROVE') { p.reviewDecision = 'APPROVED'; p.mergeState = 'CLEAN'; } else p.reviewDecision = 'CHANGES_REQUESTED';
      return [200, {}];
    }
    if (rest.endsWith('/comments')) { p.comments.push({ login, body: body.body }); return [201, {}]; }
    if (rest.endsWith('/merge')) {
      if (body.sha !== p.oid) return [409, { message: 'Head branch was modified. Review and try the merge again.' }];
      p.state = 'MERGED'; gh.onMerge?.(p);
      return [200, { merged: true }];
    }
    if (method === 'PATCH') { p.body = body.body; return [200, {}]; }
    return [200, { body: p.body }];
  }

  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      const login = Object.keys(TOKENS).find((k) => req.headers.authorization === `Bearer ${TOKENS[k]}`);
      const body = text ? JSON.parse(text) : undefined;
      const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof data === 'string' ? data : JSON.stringify(data)); };
      if (!login) return send(401, { message: 'Bad credentials' });
      gh.calls.push({ login, method: req.method, path: req.url, body });
      if (req.url === '/graphql') {
        // The real GitHub answers part of a query that is too large, along with this error.
        if (body.variables.ids?.length > gh.maxNodes) return send(200, { data: { nodes: body.variables.ids.map(() => null) }, errors: [{ message: 'Resource limits for this query exceeded.' }] });
        return send(200, { data: graphql(login, body) });
      }
      send(...rest(login, req.method, req.url, body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  gh.url = `http://127.0.0.1:${server.address().port}`;
  return gh;
};
