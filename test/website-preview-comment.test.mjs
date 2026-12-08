// website_publish comments the Cloudflare Pages preview link on pull requests only: the
// push lanes (tags, direct pushes, fork merges) deploy too, but have no PR to comment on.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const find = findStep("website_publish", (s) => s.name === "Find Cloudflare Pages link comment");
const comment = findStep("website_publish", (s) =>
	s.name?.startsWith("Create or update Cloudflare Pages link comment"),
);

const pullRequest = { event_name: "pull_request", event: { pull_request: { number: 7 } } };
const push = { event_name: "push", event: {} };
const deployed = { deploy_cf_pages: { outputs: { "deployment-url": "https://x.pages.dev" } } };

describe("Cloudflare Pages link comment conditions", () => {
	it("finds and comments on a pull request", () => {
		expect(condition(find.if, { github: pullRequest, steps: deployed })).to.equal(true);
		expect(condition(comment.if, { github: pullRequest, steps: deployed })).to.equal(true);
	});

	it("skips both steps on a push", () => {
		expect(condition(find.if, { github: push, steps: deployed })).to.equal(false);
		expect(condition(comment.if, { github: push, steps: deployed })).to.equal(false);
	});

	it("does not comment on a pull request without a deployment link", () => {
		expect(condition(comment.if, { github: pullRequest, steps: {} })).to.equal(false);
	});
});
