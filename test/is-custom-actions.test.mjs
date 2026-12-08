// is_custom finds the caller's .github/actions/{test,publish,finalize,clean,always} by
// walking the versioned commit's trees with the Git Database API, without a checkout.
import { describe, it } from "node:test";
import { expect } from "chai";
import { interpolate } from "./actions.mjs";
import { findStep, runGithubScript, workflow } from "./workflow.mjs";

const step = findStep("is_custom", (s) => s.id === "custom");

const tree = (sha, entries) => [sha, entries];
const dir = (path) => ({ path, type: "tree", sha: `${path}-tree` });
const file = (path) => ({ path, type: "blob", sha: `${path}-blob` });

// Runs the step against a commit whose root tree is "root", and returns its outputs
const outputsFor = async (trees) => {
	const outputs = {};
	const byShas = new Map(trees);
	const read = [];
	await runGithubScript(step, {
		github: {
			rest: {
				git: {
					getCommit: ({ commit_sha }) => {
						read.push(commit_sha);
						return Promise.resolve({ data: { tree: { sha: "root" } } });
					},
					getTree: ({ tree_sha }) =>
						Promise.resolve({ data: { tree: byShas.get(tree_sha) ?? [] } }),
				},
			},
		},
		core: { setOutput: (name, value) => (outputs[name] = value) },
		context: { repo: { owner: "o", repo: "r" } },
		env: { SHA: "versioned-commit" },
	});
	expect(read).to.deep.equal(["versioned-commit"]);
	return outputs;
};

describe("is_custom: Check for custom actions", () => {
	it("finds each custom action directory", async () => {
		const outputs = await outputsFor([
			tree("root", [dir(".github"), file("README.md")]),
			tree(".github-tree", [dir("workflows"), dir("actions")]),
			tree("actions-tree", [
				...["test", "publish", "finalize", "clean", "always", "other"].map(dir),
			]),
		]);
		expect(outputs).to.deep.equal({
			test: "true",
			publish: "true",
			finalize: "true",
			clean: "true",
			always: "true",
		});
	});

	it("only counts directories", async () => {
		const outputs = await outputsFor([
			tree("root", [dir(".github")]),
			tree(".github-tree", [dir("actions")]),
			tree("actions-tree", [file("test"), dir("publish")]),
		]);
		expect(outputs).to.deep.equal({ publish: "true" });
	});

	it("finds none without .github/actions", async () => {
		expect(await outputsFor([tree("root", [file("README.md")])])).to.deep.equal({});
		expect(
			await outputsFor([
				tree("root", [dir(".github")]),
				tree(".github-tree", [dir("workflows")]),
			]),
		).to.deep.equal({});
	});

	it("reads the versioned commit rather than its tag object", () => {
		const sha = (outputs) =>
			interpolate(step.env.SHA, { needs: { versioned_source: { outputs } } });
		expect(sha({ commit_sha: "commit", sha: "tag-object" })).to.equal("commit");
		expect(sha({ sha: "commit" })).to.equal("commit");
	});

	it("does not check out the source", () => {
		expect(
			workflow.jobs.is_custom.steps.filter((s) => s.uses?.startsWith("actions/checkout@")),
		).to.deep.equal([]);
	});
});
