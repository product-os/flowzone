// event_types' "Reject missing secrets" step fails only when none of the three secrets is
// set, and never puts a secret's value into its script.
import { describe, it } from "node:test";
import { expect } from "chai";
import { runBashStep } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const step = findStep("event_types", (s) => s.name === "Reject missing secrets");
const NAMES = ["FLOWZONE_TOKEN", "FLOWZONE_APP_PRIVATE_KEY", "GH_APP_PRIVATE_KEY"];

// Unset secrets are missing from the secrets context
const run = (secrets) => runBashStep("event_types", step, { context: { secrets } });

describe("Reject missing secrets", () => {
	it("fails without any of the secrets", () => {
		const result = run({});
		expect(result.status).to.equal(1);
		expect(result.stdout).to.include("::error::Must specify either");
	});

	it("fails when the secrets are empty", () => {
		expect(run(Object.fromEntries(NAMES.map((n) => [n, ""]))).status).to.equal(1);
	});

	for (const name of NAMES) {
		it(`passes with only ${name}`, () => {
			const result = run({ [name]: "value" });
			expect(result.status, result.stdout + result.stderr).to.equal(0);
		});
	}

	it("does not run a secret's value", () => {
		const result = run({ FLOWZONE_TOKEN: "x' ] || echo injected; [ 'y" });
		expect(result.status, result.stdout + result.stderr).to.equal(0);
		expect(result.stdout).not.to.include("injected");
	});

	it("keeps secrets out of the script", () => {
		expect(step.run).not.to.include("secrets.");
	});
});
