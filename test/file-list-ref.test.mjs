// file_list has to list the commit that versioned_source checks out, which every job gated
// on its output builds on. Both are evaluated with GitHub's own expression evaluator.
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { truthy } from "@actions/expressions/result";
import { describe, it } from "node:test";
import { expect } from "chai";
import { isFlowzoneCheckout, workflow } from "./workflow.mjs";

const evaluate = (expression, github) => {
	const ast = new Parser(
		new Lexer(expression).lex().tokens,
		["github"],
		[],
	).parse();
	return new Evaluator(
		ast,
		JSON.parse(JSON.stringify({ github }), data.reviver),
	).evaluate();
};

// A value that is a single `${{ }}` template, as GitHub interpolates it
const interpolate = (value, github) => {
	const [, expression] = /^\$\{\{([\s\S]*)\}\}$/.exec(String(value).trim());
	return evaluate(expression, github).coerceString();
};

// The ref of the checkout step that runs in versioned_source (of the caller's repository)
const checkedOutRef = (github) => {
	const refs = workflow.jobs.versioned_source.steps
		.filter(
			(s) =>
				s.uses?.startsWith("actions/checkout@") &&
				!isFlowzoneCheckout(s) &&
				(s.if == null || truthy(evaluate(String(s.if), github))),
		)
		.map((s) => interpolate(s.with.ref, github));
	expect(refs).to.have.lengthOf(1);
	return refs[0];
};

const listedRefs = (github) =>
	workflow.jobs.file_list.steps.map((s) => interpolate(s.env.REF, github));

const HEAD = "h".repeat(40);
const MERGE = "m".repeat(40);
const PUSHED = "p".repeat(40);

const events = {
	"an open PR": {
		event_name: "pull_request",
		sha: MERGE,
		event: {
			action: "synchronize",
			pull_request: { state: "open", merged: false, head: { sha: HEAD } },
		},
	},
	"a merged PR": {
		event_name: "pull_request",
		sha: MERGE,
		event: {
			action: "closed",
			pull_request: { state: "closed", merged: true, head: { sha: HEAD } },
		},
	},
	"a push": {
		event_name: "push",
		sha: PUSHED,
		event: { ref: "refs/heads/master" },
	},
};

const expected = {
	"an open PR": HEAD,
	"a merged PR": MERGE,
	"a push": PUSHED,
};

describe("file_list ref", () => {
	it("is set by both listing steps", () => {
		expect(workflow.jobs.file_list.steps).to.have.lengthOf(2);
	});

	for (const [name, github] of Object.entries(events)) {
		it(`lists the commit versioned_source checks out for ${name}`, () => {
			expect(checkedOutRef(github)).to.equal(expected[name]);
			expect(listedRefs(github)).to.deep.equal([
				expected[name],
				expected[name],
			]);
		});
	}
});
