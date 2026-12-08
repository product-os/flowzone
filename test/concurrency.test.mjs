// The workflow's concurrency group keeps a merge's push run (and the push of its versioned
// commit) from evicting the pending merged-PR run that versions and finalizes the merge.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition, interpolate } from "./actions.mjs";
import { workflow } from "./workflow.mjs";

const group = (github) =>
	interpolate(workflow.concurrency.group, { github: { workflow: "Flowzone", ...github } });
const cancelInProgress = (github) =>
	condition(workflow.concurrency["cancel-in-progress"], { github });

describe("concurrency", () => {
	it("puts a merged-PR run and a push of the same ref in different groups", () => {
		// Whatever ref the merged-PR run has, a push to that ref must not share its group
		for (const ref of ["refs/heads/master", "refs/pull/7/merge"]) {
			expect(group({ event_name: "pull_request", ref })).not.to.equal(
				group({ event_name: "push", ref }),
			);
		}
	});

	it("groups runs by event and ref", () => {
		// Every push to the default branch queues in one group, apart from tag pushes
		expect(group({ event_name: "push", ref: "refs/heads/master" })).to.equal(
			"Flowzone-push-refs/heads/master",
		);
		expect(group({ event_name: "push", ref: "refs/tags/v1.2.3" })).to.equal(
			"Flowzone-push-refs/tags/v1.2.3",
		);
		expect(group({ event_name: "pull_request", ref: "refs/pull/7/merge" })).to.equal(
			"Flowzone-pull_request-refs/pull/7/merge",
		);
	});

	it("only cancels in-progress runs of open pull requests", () => {
		expect(cancelInProgress({ ref: "refs/pull/7/merge" })).to.equal(true);
		expect(cancelInProgress({ ref: "refs/heads/master" })).to.equal(false);
		expect(cancelInProgress({ ref: "refs/tags/v1.2.3" })).to.equal(false);
	});
});
