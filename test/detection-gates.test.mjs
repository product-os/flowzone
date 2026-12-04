// is_python and is_cargo only start a runner (and check out the source) for projects with
// their manifest. Their job-level `if:` is evaluated with GitHub's own expression evaluator.
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { truthy } from "@actions/expressions/result";
import { describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

// Whether the job runs, assuming its needs succeeded: a missing `if:` always runs
const runs = (jobName, { files, inputs = {}, event = { action: "opened" } }) => {
	const condition = workflow.jobs[jobName].if;
	if (condition == null) {
		return true;
	}
	const context = {
		inputs: {
			cargo_targets: "x86_64-unknown-linux-gnu",
			...inputs,
		},
		needs: {
			file_list: { outputs: { workdir: files == null ? "" : JSON.stringify(files) } },
		},
		github: { event },
	};
	const expression = String(condition)
		.trim()
		.replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
	const ast = new Parser(
		new Lexer(expression).lex().tokens,
		Object.keys(context),
		[],
	).parse();
	return truthy(
		new Evaluator(ast, JSON.parse(JSON.stringify(context), data.reviver)).evaluate(),
	);
};

const closedPr = (merged) => ({
	action: "closed",
	pull_request: { merged },
});

for (const [jobName, manifest] of [
	["is_python", "pyproject.toml"],
	["is_cargo", "Cargo.toml"],
]) {
	describe(`${jobName} job condition`, () => {
		it(`runs when the working directory has ${manifest}`, () => {
			expect(runs(jobName, { files: ["README.md", manifest] })).to.equal(true);
		});

		it(`skips when the working directory has no ${manifest}`, () => {
			expect(runs(jobName, { files: ["README.md", "package.json"] })).to.equal(
				false,
			);
		});

		it(`matches ${manifest} by its whole name`, () => {
			expect(
				runs(jobName, { files: [`${manifest}.bak`, `old-${manifest}`] }),
			).to.equal(false);
		});

		it("skips when file_list has no output", () => {
			expect(runs(jobName, { files: null })).to.equal(false);
		});

		it("runs when a PR is closed by merging it", () => {
			expect(runs(jobName, { files: [manifest], event: closedPr(true) })).to.equal(
				true,
			);
		});

		it("skips when a PR is closed without merging", () => {
			expect(
				runs(jobName, { files: [manifest], event: closedPr(false) }),
			).to.equal(false);
		});
	});
}

describe("is_cargo job condition with no cargo_targets", () => {
	it("skips even with a Cargo.toml", () => {
		expect(
			runs("is_cargo", { files: ["Cargo.toml"], inputs: { cargo_targets: "" } }),
		).to.equal(false);
	});
});
