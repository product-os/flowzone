// file_list runs for the same events as versioned_source, which every job that reads its
// listings needs. Both job conditions are evaluated with GitHub's own expression evaluator.
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { truthy } from "@actions/expressions/result";
import { describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

// Whether the job runs, assuming its needs succeeded: a missing `if:` always runs
const runs = (jobName, github) => {
	const condition = workflow.jobs[jobName].if;
	if (condition == null) {
		return true;
	}
	const ast = new Parser(
		new Lexer(String(condition)).lex().tokens,
		["github"],
		[],
	).parse();
	return truthy(
		new Evaluator(
			ast,
			JSON.parse(JSON.stringify({ github }), data.reviver),
		).evaluate(),
	);
};

const pr = (action, state, merged) => ({
	event_name: "pull_request",
	event: { action, pull_request: { state, merged } },
});

const events = [
	["an opened PR", pr("opened", "open", false), true],
	["a synchronized PR", pr("synchronize", "open", false), true],
	["a merged PR", pr("closed", "closed", true), true],
	["a PR closed without merging", pr("closed", "closed", false), false],
	[
		"a push",
		{ event_name: "push", event: { ref: "refs/heads/master" } },
		true,
	],
];

describe("file_list job condition", () => {
	// Skipping file_list is only safe while nothing reads its listings on events where
	// versioned_source skips
	it("is only read by jobs that also need versioned_source", () => {
		const readers = Object.entries(workflow.jobs).filter(([, job]) =>
			JSON.stringify(job).includes("needs.file_list.outputs"),
		);
		expect(readers).to.not.be.empty;
		for (const [jobName, job] of readers) {
			expect([job.needs].flat(), jobName).to.include("versioned_source");
		}
	});

	for (const [name, github, expected] of events) {
		it(`${expected ? "runs" : "skips"} for ${name}, like versioned_source`, () => {
			expect(runs("file_list", github)).to.equal(expected);
			expect(runs("versioned_source", github)).to.equal(expected);
		});
	}
});
