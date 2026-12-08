// is_cloudformation installs its YAML parser from Flowzone's tools lockfile, and holds no
// org-wide credential (app key, app token or FLOWZONE_TOKEN) unless the repository has
// submodules.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition, interpolate } from "./actions.mjs";
import { findStep, isToolsCheckout, workflow } from "./workflow.mjs";

const job = "is_cloudformation";
const steps = workflow.jobs[job].steps;
const decode = findStep(job, (s) => s.id === "decode");
// The caller's checkout, not the one of Flowzone's tools
const checkout = findStep(
	job,
	(s) => s.uses?.startsWith("actions/checkout@") && !isToolsCheckout(s),
);
const tools = findStep(job, (s) => s.id === "npm_tools");
const validate = findStep(job, (s) => s.id === "validate_files");
const stacks = findStep(job, (s) => s.id === "cloudformation_stacks");

const context = (hasSubmodules) => ({
	inputs: { app_id: "123" },
	needs: { versioned_source: { outputs: { has_submodules: hasSubmodules } } },
	secrets: { FLOWZONE_TOKEN: "pat" },
	github: { token: "github-token" },
});

describe("is_cloudformation", () => {
	it("parses the templates with the yaml module from Flowzone's tools lockfile", () => {
		expect(steps.indexOf(tools)).to.be.lessThan(steps.indexOf(validate));
		expect(validate.env.NODE_PATH).to.equal("${{ steps.npm_tools.outputs.node-modules }}");
		expect(validate.with.script).to.include("require('yaml')");
	});

	it("does not set NODE_PATH for the whole job", () => {
		const runs = steps.map((s) => s.run ?? "").join("\n");
		expect(runs).not.to.include("NODE_PATH");
	});

	describe("without submodules", () => {
		it("does not decode the app key", () => {
			expect(condition(decode.if, context("false"))).to.equal(false);
		});

		it("checks out with the job's own token", () => {
			expect(checkout.with.token).to.equal("${{ github.token }}");
		});

		it("fetches the diff with the job's own token", () => {
			expect(interpolate(stacks.env.GIT_AUTH_TOKEN, context("false"))).to.equal(
				"github-token",
			);
		});
	});

	describe("with submodules", () => {
		it("decodes the app key to mint the checkout token", () => {
			expect(condition(decode.if, context("true"))).to.equal(true);
		});

		it("falls back to FLOWZONE_TOKEN for private submodules without an app token", () => {
			expect(interpolate(stacks.env.GIT_AUTH_TOKEN, context("true"))).to.equal("pat");
		});
	});

	it("does not reference FLOWZONE_TOKEN outside submodule paths", () => {
		const unconditional = workflow.jobs[job].steps.filter(
			(s) =>
				JSON.stringify(s).includes("secrets.FLOWZONE_TOKEN") &&
				!JSON.stringify(s).includes("has_submodules == 'true'"),
		);
		expect(unconditional).to.deep.equal([]);
	});
});
