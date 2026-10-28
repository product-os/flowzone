// docker_test's "Write docker bake file" step writes is_docker's bake JSON as it is,
// whatever characters the bake files put in it.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { expect } from "chai";
import { runBashStep } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const step = findStep("docker_test", (s) => s.name === "Write docker bake file");

const dir = mkdtempSync(join(tmpdir(), "docker-bake-file-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("Write docker bake file", () => {
	for (const [name, label] of [
		["plain values", "plain"],
		["a single quote", "it's"],
		["shell syntax", "$(touch pwned) `id` $HOME \"quoted\""],
	]) {
		it(`writes the bake JSON unchanged with ${name}`, () => {
			const bake = JSON.stringify({
				target: { default: { labels: { description: label } } },
			});
			const bakeFile = join(dir, "docker-bake.json");
			const result = runBashStep("docker_test", step, {
				context: { needs: { is_docker: { outputs: { docker_bake_json: bake } } } },
				env: { DOCKER_BAKE_FILE: bakeFile },
				cwd: dir,
			});
			expect(result.status, result.stderr).to.equal(0);
			expect(JSON.parse(readFileSync(bakeFile, "utf8"))).to.deep.equal(
				JSON.parse(bake),
			);
		});
	}
});
