// is_cloudformation validates aws-cf-templates.{json,yaml,yml} with Flowzone's CloudFormation
// plugin: the job's `cloudformation` and `templates_json` outputs are the plugin's `enabled`
// and `result`, and the plugin parses YAML with the parser from its own lockfile, never one
// from the caller's checkout.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { expect } from "chai";
import { parse } from "yaml";
import { interpolate } from "./actions.mjs";
import { pluginStep, runGithubScript, workflow } from "./workflow.mjs";

const job = workflow.jobs.is_cloudformation;
const action = parse(
	readFileSync(new URL("../.github/actions/cloudformation/action.yml", import.meta.url), "utf8"),
);
const validate = action.runs.steps.find((s) => s.uses?.startsWith("actions/github-script@"));
// A yaml module that stands in for the plugin's node_modules: the repository's own
const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

const HEAD_SHA = "1111111111111111111111111111111111111111";
const MERGE_SHA = "2222222222222222222222222222222222222222";

const pullRequest = (headRepo, baseRepo = "org/repo", extra = {}) => ({
	action: "opened",
	pull_request: { head: { repo: { full_name: headRepo }, sha: HEAD_SHA }, ...extra },
	repository: { full_name: baseRepo },
});

const mergedPullRequest = (headRepo) => ({
	...pullRequest(headRepo, "org/repo", { merged: true, state: "closed" }),
	action: "closed",
});

// A push carries no pull_request: its head is the pushed commit, in the repository itself.
// From the payload alone, a fork merge (event_types' fork_merge) and any other push look the
// same apart from the commit.
const push = (ref = "refs/heads/master", message = "Merge pull request from fork/repo") => ({
	ref,
	after: MERGE_SHA,
	head_commit: { id: MERGE_SHA, message },
	repository: { full_name: "org/repo", default_branch: "master" },
});

const PUSH_SKIP = `CloudFormation stacks are skipped for the merged commit ${MERGE_SHA} on the push lane: for now they run on pull request events only.`;

// Runs the plugin's script in a checkout holding `files`, and returns its outputs, warnings
// and return value
const validateIn = async (files, payload = pullRequest("org/repo")) => {
	const cwd = mkdtempSync(join(tmpdir(), "flowzone-cfn-"));
	try {
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(cwd, name, ".."), { recursive: true });
			writeFileSync(join(cwd, name), content);
		}
		const outputs = {};
		const warnings = [];
		const infos = [];
		const core = {
			setOutput: (name, value) => {
				outputs[name] = value;
			},
			warning: (message) => warnings.push(message),
			info: (message) => infos.push(message),
		};
		const result = await runGithubScript(validate, {
			core,
			context: { payload },
			env: { NODE_MODULES },
			cwd,
		});
		return { outputs, warnings, infos, result };
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
};

const STACKS_YAML = "stacks:\n  - name: one\n    template: one.yml\n";

describe("the CloudFormation plugin", () => {
	it("is the step whose outputs are the job's", () => {
		const step = pluginStep("is_cloudformation", "cloudformation");
		expect(step.id).to.equal("validate_files");
		expect(step.name).to.equal("Validate CloudFormation file(s)");
		expect(job.outputs.cloudformation).to.equal("${{ steps.validate_files.outputs.enabled }}");
		expect(job.outputs.templates_json).to.equal("${{ steps.validate_files.outputs.result }}");
		const steps = { validate: { outputs: { enabled: "true", result: '{"stacks":[]}' } } };
		expect(interpolate(action.outputs.enabled.value, { steps })).to.equal("true");
		expect(interpolate(action.outputs.result.value, { steps })).to.equal('{"stacks":[]}');
		expect(validate.id).to.equal("validate");
		expect(validate.with["result-encoding"]).to.equal("json");
	});

	it("reads the yaml parser from its own install, by absolute path", () => {
		const install = action.runs.steps.find((s) => s.id === "install");
		expect(action.runs.steps.indexOf(install)).to.be.lessThan(
			action.runs.steps.indexOf(validate),
		);
		expect(validate.env.NODE_MODULES).to.equal("${{ steps.install.outputs.node-modules }}");
		expect(validate.with.script).to.include("require(path.join(process.env.NODE_MODULES, 'yaml'))");
		expect(validate.with.script).not.to.include("require('yaml')");
	});

	for (const name of ["aws-cf-templates.yml", "aws-cf-templates.yaml"]) {
		it(`enables stacks listed in ${name}`, async () => {
			const run = await validateIn({ [name]: STACKS_YAML });
			expect(run.outputs.enabled).to.equal("true");
			expect(run.result).to.deep.equal({ stacks: [{ name: "one", template: "one.yml" }] });
			expect(run.warnings).to.deep.equal([]);
		});
	}

	it("reads aws-cf-templates.json before a YAML file", async () => {
		const run = await validateIn({
			"aws-cf-templates.json": JSON.stringify({ stacks: [{ name: "json" }] }),
			"aws-cf-templates.yml": STACKS_YAML,
		});
		expect(run.outputs.enabled).to.equal("true");
		expect(run.result).to.deep.equal({ stacks: [{ name: "json" }] });
	});

	it("reads aws-cf-templates.yaml before aws-cf-templates.yml", async () => {
		const run = await validateIn({
			"aws-cf-templates.yaml": "stacks:\n  - name: yaml\n",
			"aws-cf-templates.yml": STACKS_YAML,
		});
		expect(run.result).to.deep.equal({ stacks: [{ name: "yaml" }] });
	});

	it("is not enabled without stacks", async () => {
		const run = await validateIn({ "aws-cf-templates.yml": "other: true\n" });
		expect(run.outputs.enabled).to.equal("false");
		expect(run.result).to.equal(undefined);
		expect(run.warnings).to.deep.equal(["invalid YAML/JSON or no CloudFormation stacks?"]);
	});

	it("is not enabled without a file", async () => {
		const run = await validateIn({});
		expect(run.outputs.enabled).to.equal("false");
	});

	it("is not enabled, and warns, for a file that does not parse", async () => {
		const run = await validateIn({ "aws-cf-templates.yml": "stacks: [\n" });
		expect(run.outputs.enabled).to.equal("false");
		expect(run.warnings).to.have.lengthOf(1);
		expect(run.warnings[0]).to.match(/^Failed to parse CloudFormation templates: /);
	});

	it("skips stacks for a pull request from another repository", async () => {
		const run = await validateIn(
			{ "aws-cf-templates.yml": STACKS_YAML },
			pullRequest("fork/repo"),
		);
		expect(run.outputs.enabled).to.equal("false");
		expect(run.result).to.equal(undefined);
		expect(run.warnings).to.deep.equal([
			"CloudFormation stacks are skipped for external contributions.",
		]);
	});

	it("does not load a yaml module from the caller's checkout", async () => {
		const run = await validateIn({
			"aws-cf-templates.yml": STACKS_YAML,
			"node_modules/yaml/package.json": JSON.stringify({ name: "yaml", main: "index.js" }),
			"node_modules/yaml/index.js": "exports.parse = () => ({ stacks: [{ name: 'decoy' }] });",
		});
		expect(run.result).to.deep.equal({ stacks: [{ name: "one", template: "one.yml" }] });
	});

	describe("for each event that runs it", () => {
		const files = { "aws-cf-templates.yml": STACKS_YAML };
		const parsed = { stacks: [{ name: "one", template: "one.yml" }] };

		it("enables stacks for a pull request from this repository, at its head", async () => {
			const run = await validateIn(files, pullRequest("org/repo"));
			expect(run.outputs.enabled).to.equal("true");
			expect(run.result).to.deep.equal(parsed);
			expect(run.warnings).to.deep.equal([]);
			expect(run.infos).to.deep.equal([
				`CloudFormation stacks are enabled for the pull request head ${HEAD_SHA} in org/repo.`,
			]);
		});

		it("enables stacks for a merged pull request from this repository, for cloudformation_finalize", async () => {
			const run = await validateIn(files, mergedPullRequest("org/repo"));
			expect(run.outputs.enabled).to.equal("true");
			expect(run.result).to.deep.equal(parsed);
			expect(run.warnings).to.deep.equal([]);
			expect(run.infos).to.deep.equal([
				`CloudFormation stacks are enabled for the merged pull request head ${HEAD_SHA} in org/repo.`,
			]);
		});

		for (const [description, payload] of [
			["an open pull request from another repository", pullRequest("fork/repo")],
			["a merged pull request from another repository", mergedPullRequest("fork/repo")],
			[
				"a pull request whose head repository was deleted",
				{ ...pullRequest("org/repo"), pull_request: { head: { repo: null, sha: HEAD_SHA } } },
			],
		]) {
			it(`skips stacks, as an external contribution, for ${description}`, async () => {
				const run = await validateIn(files, payload);
				expect(run.outputs.enabled).to.equal("false");
				expect(run.result).to.equal(undefined);
				expect(run.warnings).to.deep.equal([
					"CloudFormation stacks are skipped for external contributions.",
				]);
			});
		}

		for (const [description, payload] of [
			["the push of a fork merge", push()],
			["an ordinary push to the default branch", push("refs/heads/master", "Direct commit")],
			["a tag push", push("refs/tags/v1.2.3", "v1.2.3")],
		]) {
			it(`skips stacks on purpose, as a merged commit, for ${description}`, async () => {
				const run = await validateIn(files, payload);
				expect(run.outputs.enabled).to.equal("false");
				expect(run.result).to.equal(undefined);
				expect(run.warnings).to.deep.equal([PUSH_SKIP]);
				expect(run.infos).to.deep.equal([]);
			});
		}

		for (const [description, payload] of [
			["a payload with no head at all", { repository: { full_name: "org/repo" } }],
			[
				"a push that deletes a ref",
				{ ...push(), after: "0000000000000000000000000000000000000000", head_commit: null },
			],
		]) {
			it(`skips stacks, with a reason, for ${description}`, async () => {
				const run = await validateIn(files, payload);
				expect(run.outputs.enabled).to.equal("false");
				expect(run.result).to.equal(undefined);
				expect(run.warnings).to.deep.equal([
					"CloudFormation stacks are skipped: the event has no head commit, from a pull request or a push.",
				]);
			});
		}

		it("takes the head from the same event fields as the stacks matrix", () => {
			const stacks = job.steps.find((s) => s.id === "cloudformation_stacks");
			expect(stacks.env.HEAD_SHA).to.equal(
				"${{ github.event.pull_request.head.sha || github.event.head_commit.id }}",
			);
			expect(validate.with.script).to.include("payload.pull_request.head?.sha");
			expect(validate.with.script).to.include("payload.head_commit.id");
		});
	});
});
