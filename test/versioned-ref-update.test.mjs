// versioned_source's last steps (Create commit object, Create tag object, Update git
// reference, Create tag object for the earlier attempt's versioned commit, Create git
// reference), run in the order the workflow lists them against an
// in-memory mock of GitHub's git database API, for a merged PR. Covers a first run, the
// re-run states a failure part way through leaves behind, and a base branch that moved.
import { createHash } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import { expect } from "chai";
import { runGithubScript, workflow } from "./workflow.mjs";

const job = workflow.jobs.versioned_source;
const steps = job.steps.filter(
	(s) =>
		["create_commit", "create_tag", "create_tag_reused"].includes(s.id) ||
		/^(Update|Create) git reference/.test(s.name ?? ""),
);

const PARENT = "p".repeat(40);
const TAG = "v1.2.3";
const BRANCH = "master";
const versionedMessage = (tag) => `${tag}\n\nFlowzone-version-commit: true`;

let clock = 0;
const hash = (o) =>
	createHash("sha1")
		.update(JSON.stringify({ ...o, t: clock++ }))
		.digest("hex");
// versionist writes timestamps into the changelog, so every run's tree differs
const newTree = () => hash({ tree: "versioned" });

const apiError = (status, message) =>
	Object.assign(new Error(message), { status });

// A minimal git database (commits, annotated tags and refs) behind the octokit calls the
// steps make
const makeRepo = () => {
	const commits = new Map([
		[PARENT, { tree: "x".repeat(40), parents: [], message: "merge" }],
	]);
	const tags = new Map();
	const refs = new Map([[`heads/${BRANCH}`, { type: "commit", sha: PARENT }]]);
	const isAncestor = (a, b) => {
		for (let c = b; c != null; c = commits.get(c)?.parents[0]) {
			if (c === a) {
				return true;
			}
		}
		return false;
	};
	const strip = (ref) => ref.replace(/^refs\//, "");
	const commit = (tree, parents, message) => {
		const sha = hash({ tree, parents, message });
		commits.set(sha, {
			tree,
			parents,
			message,
			author: { name: "bot", email: "bot@example.com" },
		});
		return sha;
	};
	const tag = (name, object) => {
		const sha = hash({ name, object });
		tags.set(sha, { tag: name, object: { sha: object, type: "commit" } });
		return sha;
	};
	const git = {
		createCommit: async ({ message, tree, parents }) => {
			const sha = commit(tree, parents, message);
			return { data: { sha, ...commits.get(sha) } };
		},
		getCommit: async ({ commit_sha }) => {
			const c = commits.get(commit_sha);
			if (c == null) {
				throw apiError(404, "Not Found");
			}
			return {
				data: {
					sha: commit_sha,
					...c,
					tree: { sha: c.tree },
					parents: c.parents.map((sha) => ({ sha })),
				},
			};
		},
		createTag: async ({ tag: name, object }) => {
			if (!commits.has(object)) {
				throw apiError(422, "Object does not exist");
			}
			return { data: { sha: tag(name, object) } };
		},
		getTag: async ({ tag_sha }) => {
			const t = tags.get(tag_sha);
			if (t == null) {
				throw apiError(404, "Not Found");
			}
			return { data: { sha: tag_sha, ...t } };
		},
		getRef: async ({ ref }) => {
			const r = refs.get(strip(ref));
			if (r == null) {
				throw apiError(404, "Not Found");
			}
			return { data: { ref: `refs/${strip(ref)}`, object: { ...r } } };
		},
		createRef: async ({ ref, sha }) => {
			if (refs.has(strip(ref))) {
				throw apiError(422, "Reference already exists");
			}
			refs.set(strip(ref), { type: tags.has(sha) ? "tag" : "commit", sha });
			return { data: { ref } };
		},
		updateRef: async ({ ref, sha, force }) => {
			const current = refs.get(strip(ref));
			if (current == null) {
				throw apiError(422, "Reference does not exist");
			}
			if (!force && !isAncestor(current.sha, sha)) {
				throw apiError(422, "Update is not a fast forward");
			}
			refs.set(strip(ref), { type: "commit", sha });
			return { data: { ref } };
		},
	};
	const branchHead = () => refs.get(`heads/${BRANCH}`).sha;
	const moveBranch = (tree, message) =>
		refs.set(`heads/${BRANCH}`, {
			type: "commit",
			sha: commit(tree, [branchHead()], message),
		});
	return { commits, tags, refs, commit, tag, branchHead, moveBranch, github: { rest: { git } } };
};

// Evaluates the `${{ a || b }}` expressions these steps' env and the job outputs use
const evaluate = (value, ctx) =>
	String(value).replace(/\$\{\{(.*?)\}\}/g, (_, expr) => {
		for (const term of expr.split("||").map((t) => t.trim())) {
			const v = term.split(".").reduce((o, k) => o?.[k], ctx);
			if (v) {
				return v;
			}
		}
		return "";
	});

// Runs the steps as one job run would, stopping at the first failure. `failCreateTag` and
// `failCreateRef` make the tag object or tag ref creation fail, as a transient API error
// would.
const runJob = async (repo, { failCreateTag = false, failCreateRef = false } = {}) => {
	const ctx = {
		steps: {
			git_describe: { outputs: { sha: PARENT, tag: "v1.2.2" } },
			versionist: { outputs: { tag: TAG, semver: TAG.slice(1) } },
			create_tree: { outputs: { sha: newTree() } },
		},
		github: {
			base_ref: BRANCH,
			event: { repository: { default_branch: BRANCH } },
		},
		secrets: { FLOWZONE_TOKEN: "token" },
		needs: { event_types: { outputs: { trusted: "true" } } },
	};
	let failed = null;
	for (const step of steps) {
		if (
			/^Create git reference/.test(step.name) &&
			!evaluate("${{ steps.create_tag.outputs.sha }}", ctx)
		) {
			continue;
		}
		// Its `if:` runs it only when the ref update picked an earlier attempt's commit
		if (
			step.id === "create_tag_reused" &&
			evaluate("${{ steps.update_ref.outputs.sha }}", ctx) ===
				evaluate("${{ steps.create_commit.outputs.sha }}", ctx)
		) {
			continue;
		}
		const outputs = {};
		const core = {
			setOutput: (k, v) => {
				outputs[k] = v;
			},
			setFailed: (message) => {
				failed = `${step.name}: ${message}`;
			},
			info: () => {},
			warning: () => {},
			notice: () => {},
		};
		const env = Object.fromEntries(
			Object.entries(step.env ?? {}).map(([k, v]) => [k, evaluate(v, ctx)]),
		);
		try {
			if (
				(failCreateTag && step.id === "create_tag") ||
				(failCreateRef && /^Create git reference/.test(step.name))
			) {
				throw apiError(502, "Bad gateway");
			}
			await runGithubScript(step, {
				github: repo.github,
				core,
				context: { repo: { owner: "o", repo: "r" } },
				env,
			});
		} catch (err) {
			failed = `${step.name}: threw ${err.status ?? ""} ${err.message}`;
		}
		if (step.id) {
			ctx.steps[step.id] = { outputs };
		}
		if (failed) {
			break;
		}
	}
	const outputs = Object.fromEntries(
		["sha", "commit_sha", "tag_sha"].map((k) => [k, evaluate(job.outputs[k], ctx)]),
	);
	return { failed, outputs };
};

// The branch is at a versioned commit of PARENT for TAG, the tag points at it, and the
// job outputs name that commit and that tag
const expectReleased = (repo, { failed, outputs }) => {
	expect(failed).to.equal(null);
	const head = repo.branchHead();
	const commit = repo.commits.get(head);
	expect(commit.message).to.equal(versionedMessage(TAG));
	expect(commit.parents).to.deep.equal([PARENT]);
	const tagRef = repo.refs.get(`tags/${TAG}`);
	expect(tagRef, "tag ref").to.not.equal(undefined);
	expect(repo.tags.get(tagRef.sha).object.sha).to.equal(head);
	expect(outputs).to.deep.equal({
		sha: tagRef.sha,
		commit_sha: head,
		tag_sha: tagRef.sha,
	});
};

describe("versioned_source reference updates", () => {
	let repo;
	beforeEach(() => {
		repo = makeRepo();
	});

	it("versions and tags the base branch on a first run", async () => {
		expectReleased(repo, await runJob(repo));
	});

	it("leaves the branch alone when the tag object creation failed", async () => {
		const first = await runJob(repo, { failCreateTag: true });
		expect(first.failed).to.match(/^Create tag object/);
		expect(repo.branchHead()).to.equal(PARENT);
		expectReleased(repo, await runJob(repo));
	});

	it("finishes the release when re-run after the tag ref creation failed", async () => {
		const first = await runJob(repo, { failCreateRef: true });
		expect(first.failed).to.match(/^Create git reference/);
		expectReleased(repo, await runJob(repo));
	});

	it("succeeds without changes when every job is re-run after a release", async () => {
		await runJob(repo);
		const head = repo.branchHead();
		const tag = repo.refs.get(`tags/${TAG}`).sha;
		expectReleased(repo, await runJob(repo));
		expect(repo.branchHead()).to.equal(head);
		expect(repo.refs.get(`tags/${TAG}`).sha).to.equal(tag);
	});

	it("fails without moving the branch when another merge landed meanwhile", async () => {
		repo.moveBranch("y".repeat(40), "other merge");
		const before = repo.branchHead();
		const result = await runJob(repo);
		expect(result.failed).to.not.equal(null);
		expect(repo.branchHead()).to.equal(before);
		expect(repo.refs.has(`tags/${TAG}`)).to.equal(false);
	});

	it("says the version is already released on a re-run after a later merge", async () => {
		await runJob(repo);
		repo.moveBranch("z".repeat(40), "later merge");
		const before = repo.branchHead();
		const result = await runJob(repo);
		expect(result.failed).to.match(/already released/);
		expect(repo.branchHead()).to.equal(before);
	});

	it("says the version stays untagged on a re-run after a failed tag and a later merge", async () => {
		await runJob(repo, { failCreateRef: true });
		repo.moveBranch("z".repeat(40), "later merge");
		const before = repo.branchHead();
		const result = await runJob(repo);
		expect(result.failed).to.match(/stays untagged/);
		expect(repo.branchHead()).to.equal(before);
	});

	it("does not reuse a commit of the same parent and version without the trailer", async () => {
		repo.refs.set(`heads/${BRANCH}`, {
			type: "commit",
			sha: repo.commit(newTree(), [PARENT], `${TAG}\n`),
		});
		const before = repo.branchHead();
		const result = await runJob(repo);
		expect(result.failed).to.not.equal(null);
		expect(repo.branchHead()).to.equal(before);
	});

	it("does not reuse a versioned commit of the same parent for another version", async () => {
		repo.refs.set(`heads/${BRANCH}`, {
			type: "commit",
			sha: repo.commit(newTree(), [PARENT], versionedMessage("v1.2.4")),
		});
		const before = repo.branchHead();
		const result = await runJob(repo);
		expect(result.failed).to.not.equal(null);
		expect(repo.branchHead()).to.equal(before);
	});

	it("fails when the tag already exists for another commit", async () => {
		const other = repo.commit("w".repeat(40), [PARENT], "elsewhere");
		repo.refs.set(`tags/${TAG}`, { type: "tag", sha: repo.tag(TAG, other) });
		const result = await runJob(repo);
		expect(result.failed).to.not.equal(null);
		expect(repo.tags.get(repo.refs.get(`tags/${TAG}`).sha).object.sha).to.equal(
			other,
		);
	});
});
