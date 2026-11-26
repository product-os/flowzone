// Every condition on file_list's outputs (JSON arrays of file names) matches a file by its
// whole name: contains() on the JSON string would also match package.json5 or
// old-README.md.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition, interpolate } from "./actions.mjs";
import { findStep, workflow } from "./workflow.mjs";

const jobIf = (jobName) => (ctx) => condition(workflow.jobs[jobName].if, ctx);
const jobOutput = (jobName, output) => (ctx) =>
	interpolate(workflow.jobs[jobName].outputs[output], ctx) === "true";
const stepIf = (jobName, name) => (ctx) =>
	condition(findStep(jobName, (s) => s.name === name).if, ctx);

// [description, evaluate, file name that enables it, file_list output it reads]
const checks = [
	["pre_commit_hooks job", jobIf("pre_commit_hooks"), ".pre-commit-config.yaml", "root"],
	["is_npm job", jobIf("is_npm"), "package.json"],
	["is_npm has_npm_lockfile output", jobOutput("is_npm", "has_npm_lockfile"), "package-lock.json"],
	["is_npm has_npm_lockfile output", jobOutput("is_npm", "has_npm_lockfile"), "npm-shrinkwrap.json"],
	["is_docker job", jobIf("is_docker"), "docker-compose.test.yml"],
	["is_docker job", jobIf("is_docker"), "docker-compose.test.yaml"],
	["is_docker docker_compose_tests output", jobOutput("is_docker", "docker_compose_tests"), "docker-compose.test.yml"],
	["is_docker docker_compose_tests output", jobOutput("is_docker", "docker_compose_tests"), "docker-compose.test.yaml"],
	...["aws-cf-templates.yaml", "aws-cf-templates.yml", "aws-cf-templates.json"].flatMap(
		(file) => [
			["is_cloudformation job", jobIf("is_cloudformation"), file],
			[
				"Validate CloudFormation file(s) step",
				stepIf("is_cloudformation", "Validate CloudFormation file(s)"),
				file,
			],
		],
	),
	["Docusaurus Builder step", stepIf("website_publish", "Docusaurus Builder"), "README.md"],
];

const contextWith = (output, files) => ({
	github: { event_name: "pull_request", event: { action: "opened" } },
	inputs: { docker_images: "", docusaurus_website: true },
	needs: {
		file_list: { outputs: { [output]: files == null ? "" : JSON.stringify(files) } },
	},
});

for (const [description, evaluate, file, output = "workdir"] of checks) {
	describe(`${description} for ${file}`, () => {
		it("is enabled by the file", () => {
			expect(evaluate(contextWith(output, ["LICENSE", file]))).to.equal(true);
		});

		it("is not enabled by longer names containing it", () => {
			expect(
				evaluate(contextWith(output, [`${file}5`, `old-${file}`, `${file}.bak`])),
			).to.equal(false);
		});

		it("is not enabled when file_list has no output", () => {
			expect(evaluate(contextWith(output, null))).to.equal(false);
		});
	});
}

describe("file_list outputs", () => {
	it("are never searched as strings", () => {
		const strings = [];
		const collect = (value) => {
			if (typeof value === "string") {
				strings.push(value);
			} else if (value != null && typeof value === "object") {
				Object.values(value).forEach(collect);
			}
		};
		collect(workflow.jobs);
		expect(
			strings.filter((s) => /contains\(\s*needs\.file_list\.outputs\./.test(s)),
		).to.deep.equal([]);
	});
});
