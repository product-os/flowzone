// is_cloudformation's "Generate stacks matrix" step keeps the stacks whose template the
// change touches, run against a scratch git repository: added, renamed and modified
// templates count, including paths with spaces, and diff body lines that look like file
// headers don't.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { expect } from "chai";
import { findStep, runGithubScript } from "./workflow.mjs";

const step = findStep("is_cloudformation", (s) => s.id === "cloudformation_stacks");

const dir = mkdtempSync(join(tmpdir(), "cloudformation-diff-"));
const repo = join(dir, "repo");
// Keep the user's and the system's git config out of it
const env = {
	HOME: dir,
	XDG_CONFIG_HOME: dir,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (...args) =>
	execFileSync("git", args, {
		cwd: repo,
		env: { ...process.env, ...env },
		encoding: "utf8",
	}).trim();
const write = (file, content) => {
	mkdirSync(dirname(join(repo, file)), { recursive: true });
	writeFileSync(join(repo, file), content);
};
const commit = () => {
	git("add", "-A");
	git("commit", "-q", "-m", "change");
	return git("rev-parse", "HEAD");
};

const STACKS = {
	stacks: [
		"unchanged.yaml",
		"modified.yaml",
		"with space.yaml",
		"added.yaml",
		"renamed.yaml",
	].map((template) => ({ name: template.replace(/\W/g, "-"), template: `stacks/${template}` })),
};

let base;
let head;
before(() => {
	mkdirSync(repo);
	git("init", "-q", "-b", "master");
	// The step fetches both commits from origin first
	git("remote", "add", "origin", repo);
	write("stacks/unchanged.yaml", "Resources: {}\n");
	// Removing this line puts `--- a/stacks/unchanged.yaml` in the diff body, which must
	// not count as a path
	write("stacks/modified.yaml", "Resources: {}\n-- a/stacks/unchanged.yaml\n");
	write("stacks/with space.yaml", "Resources: {}\n");
	write("stacks/old-name.yaml", "Resources:\n  Bucket:\n    Type: AWS::S3::Bucket\n");
	base = commit();
	write("stacks/modified.yaml", "Resources: { A: {} }\n");
	write("stacks/with space.yaml", "Resources: { A: {} }\n");
	write("stacks/added.yaml", "Resources: {}\n");
	renameSync(join(repo, "stacks/old-name.yaml"), join(repo, "stacks/renamed.yaml"));
	head = commit();
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("Generate stacks matrix", () => {
	it("keeps the stacks whose templates were modified, added or renamed", async () => {
		const outputs = {};
		mock.method(console, "log", () => {});
		try {
			await runGithubScript(step, {
				github: {},
				core: { setOutput: (name, value) => (outputs[name] = value) },
				context: {},
				cwd: repo,
				env: {
					...env,
					BASE_SHA: base,
					HEAD_SHA: head,
					TEMPLATES_JSON: JSON.stringify(STACKS),
					GIT_AUTH_TOKEN: "token",
				},
			});
		} finally {
			mock.restoreAll();
		}
		expect(outputs.matrix).to.have.members([
			"modified-yaml",
			"with-space-yaml",
			"added-yaml",
			"renamed-yaml",
		]);
		expect(outputs.includes.map((s) => s.stack)).to.deep.equal(outputs.matrix);
	});
});
