// is_cloudformation installs its YAML parser pinned by content, and holds no org-wide
// credential (app key, app token or FLOWZONE_TOKEN) unless the repository has submodules.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition, interpolate, runBashStep, stubCommands } from "./actions.mjs";
import { findStep, workflow } from "./workflow.mjs";

const job = "is_cloudformation";
const install = findStep(job, (s) => s.name === "Install yaml module");
const decode = findStep(job, (s) => s.id === "decode");
const checkout = findStep(job, (s) => s.uses?.startsWith("actions/checkout@"));
const stacks = findStep(job, (s) => s.id === "cloudformation_stacks");

const context = (hasSubmodules) => ({
	inputs: { app_id: "123" },
	needs: { versioned_source: { outputs: { has_submodules: hasSubmodules } } },
	secrets: { FLOWZONE_TOKEN: "pat" },
	github: { token: "github-token" },
});

describe("is_cloudformation", () => {
	it("installs an exact yaml version, checked against a pinned checksum, without scripts", () => {
		expect(install.env.YAML_VERSION).to.match(/^\d+\.\d+\.\d+$/);
		expect(install.env.YAML_SHA512).to.match(/^[0-9a-f]{128}$/);
		expect(install.run).to.include("--ignore-scripts");
		expect(install.run).to.include('if [ "${sha512}" != "${YAML_SHA512}" ]; then');
		expect(install.run).not.to.match(/npm (install|i|exec)\b|npx/);
	});

	it("fails the install when the tarball does not match the checksum", () => {
		// Stands in for a registry that serves other content for the pinned version
		const npm = stubCommands({
			npm: 'echo tampered >"yaml-${YAML_VERSION}.tgz"',
		});
		const { status } = runBashStep(job, install, { path: [npm] });
		expect(status).to.not.equal(0);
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
