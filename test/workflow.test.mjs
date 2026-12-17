// The shared helpers in test/workflow.mjs leave the test process as they found it.
import { join } from "node:path";
import { describe, it } from "node:test";
import { expect } from "chai";
import { runGithubScript } from "./workflow.mjs";

describe("runGithubScript", () => {
	const step = { with: { script: "return process.env.FLOWZONE_TEST_VAR;" } };

	it("runs the script with the given env, then restores the env", async () => {
		const result = await runGithubScript(step, {
			env: { FLOWZONE_TEST_VAR: "set" },
		});
		expect(result).to.equal("set");
		expect(process.env).to.not.have.property("FLOWZONE_TEST_VAR");
	});

	it("restores the value of a key that the env changes", async () => {
		process.env.FLOWZONE_TEST_VAR = "before";
		try {
			const result = await runGithubScript(step, {
				env: { FLOWZONE_TEST_VAR: "set" },
			});
			expect(result).to.equal("set");
			expect(process.env).to.have.property("FLOWZONE_TEST_VAR", "before");
		} finally {
			delete process.env.FLOWZONE_TEST_VAR;
		}
	});

	it("gives the env to a child process of the script", async () => {
		const script = `return require("node:child_process")
			.execFileSync(process.execPath, ["-p", "process.env.FLOWZONE_TEST_VAR"])
			.toString()
			.trim();`;
		const result = await runGithubScript(
			{ with: { script } },
			{ env: { FLOWZONE_TEST_VAR: "set" } },
		);
		expect(result).to.equal("set");
	});

	it("restores the env and cwd when the cwd does not exist", async () => {
		const cwd = process.cwd();
		let error;
		try {
			await runGithubScript(step, {
				env: { FLOWZONE_TEST_VAR: "set" },
				cwd: join(cwd, "does-not-exist"),
			});
		} catch (err) {
			error = err;
		}
		expect(error).to.have.property("code", "ENOENT");
		expect(process.env).to.not.have.property("FLOWZONE_TEST_VAR");
		expect(process.cwd()).to.equal(cwd);
	});
});
