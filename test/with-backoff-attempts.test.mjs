// with_backoff, from the "Convenience functions" step, retries a command up to ATTEMPTS times.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

describe("with_backoff attempts", () => {
	const dir = mkdtempSync(join(tmpdir(), "with-backoff-"));
	const calls = join(dir, "calls");
	let withBackoff;

	before(() => {
		// Run the step as the runner does, and take the function file it writes
		const step = Object.values(workflow.jobs)
			.flatMap((job) => job.steps ?? [])
			.find((s) => s.id === "functions");
		const script = join(dir, "step.sh");
		const output = join(dir, "output");
		writeFileSync(script, step.run);
		writeFileSync(output, "");
		const result = spawnSync(
			"bash",
			["--noprofile", "--norc", "-eo", "pipefail", script],
			{ env: { ...process.env, GITHUB_OUTPUT: output } },
		);
		expect(result.status, result.stderr.toString()).to.equal(0);
		withBackoff = readFileSync(output, "utf8").match(/^with_backoff=(.*)$/m)[1];
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(withBackoff, { force: true });
	});

	// Runs a command that always fails under with_backoff, with sleep stubbed out
	const countAttempts = (attempts) => {
		writeFileSync(calls, "");
		const result = spawnSync(
			"bash",
			[
				"--noprofile",
				"--norc",
				"-c",
				`sleep() { :; }
				fail() { echo call >> "$CALLS"; return 3; }
				source "$WITH_BACKOFF"
				ATTEMPTS=${attempts} with_backoff fail`,
			],
			{ env: { ...process.env, WITH_BACKOFF: withBackoff, CALLS: calls } },
		);
		expect(result.status).to.equal(3);
		return readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
	};

	it("tries a failing command ATTEMPTS times", () => {
		expect(countAttempts(3)).to.equal(3);
	});

	it("compares ATTEMPTS numerically, not as strings", () => {
		// As strings, "2" < "10" is false, so a string comparison stops after 2 tries
		expect(countAttempts(10)).to.equal(10);
		expect(countAttempts(12)).to.equal(12);
	});
});
