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
import { findStep, pluginStep, runGithubScript, workflow } from "./workflow.mjs";

const job = workflow.jobs.is_cloudformation;
const action = parse(
	readFileSync(new URL("../.github/actions/cloudformation/action.yml", import.meta.url), "utf8"),
);
const validate = action.runs.steps.find((s) => s.uses?.startsWith("actions/github-script@"));
// A yaml module that stands in for the plugin's node_modules: the repository's own
const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

const MERGE_SHA = "2222222222222222222222222222222222222222";

const pullRequest = (headRepo, pr = {}) => ({
	pull_request: { head: { repo: { full_name: headRepo } }, ...pr },
	repository: { full_name: "org/repo" },
});

// A push carries no pull_request. From the payload alone, a fork merge (event_types'
// fork_merge) looks like any other push.
const push = (ref = "refs/heads/master") => ({
	ref,
	head_commit: { id: MERGE_SHA },
	repository: { full_name: "org/repo" },
});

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
		const core = {
			setOutput: (name, value) => {
				outputs[name] = value;
			},
			warning: (message) => warnings.push(message),
		};
		const result = await runGithubScript(validate, {
			core,
			context: { payload },
			env: { NODE_MODULES },
			cwd,
		});
		return { outputs, warnings, result };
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

	it("does not load a yaml module from the caller's checkout", async () => {
		const run = await validateIn({
			"aws-cf-templates.yml": STACKS_YAML,
			"node_modules/yaml/package.json": JSON.stringify({ name: "yaml", main: "index.js" }),
			"node_modules/yaml/index.js": "exports.parse = () => ({ stacks: [{ name: 'decoy' }] });",
		});
		expect(run.result).to.deep.equal({ stacks: [{ name: "one", template: "one.yml" }] });
	});

	describe("for each event that runs it", () => {
		const EXTERNAL = "CloudFormation stacks are skipped for external contributions.";
		const PUSH = `CloudFormation stacks are skipped for the merged commit ${MERGE_SHA} on the push lane: for now they run on pull request events only.`;
		const NO_HEAD =
			"CloudFormation stacks are skipped: the event has no head commit, from a pull request or a push.";

		// [description, payload, warning, or none when enabled]
		for (const [description, payload, warning] of [
			["a pull request from this repository", pullRequest("org/repo")],
			["a merged pull request from this repository", pullRequest("org/repo", { merged: true })],
			["a pull request from another repository", pullRequest("fork/repo"), EXTERNAL],
			["a merged pull request from another repository", pullRequest("fork/repo", { merged: true }), EXTERNAL],
			["a pull request from a deleted fork", pullRequest("org/repo", { head: { repo: null } }), EXTERNAL],
			["a push to the default branch, a fork merge or not", push(), PUSH],
			["a tag push", push("refs/tags/v1.2.3"), PUSH],
			["a push that deletes a ref", { ...push(), head_commit: null }, NO_HEAD],
			["a payload with no head at all", { repository: { full_name: "org/repo" } }, NO_HEAD],
		]) {
			it(`${warning ? "skips" : "enables"} stacks for ${description}`, async () => {
				const run = await validateIn({ "aws-cf-templates.yml": STACKS_YAML }, payload);
				expect(run.outputs.enabled).to.equal(warning ? "false" : "true");
				expect(run.result).to.deep.equal(
					warning ? undefined : { stacks: [{ name: "one", template: "one.yml" }] },
				);
				expect(run.warnings).to.deep.equal(warning ? [warning] : []);
			});
		}

		// The plugin reads the head from the same fields as the stacks matrix: keep them in step
		it("matches HEAD_SHA in the stacks matrix", () => {
			const stacks = findStep("is_cloudformation", (s) => s.id === "cloudformation_stacks");
			expect(stacks.env.HEAD_SHA).to.equal(
				"${{ github.event.pull_request.head.sha || github.event.head_commit.id }}",
			);
		});
	});
});
