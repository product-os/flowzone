// "Publish tags for each platform" (docker_publish and docker_finalize) copies each platform
// of a multi-platform image to a `<tag>-<platform slug>` tag, and skips platforms without a
// slug, such as the unknown/unknown entries of attestation manifests.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { expect } from "chai";
import { runBashStep, stubCommands } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const dir = mkdtempSync(join(tmpdir(), "platform-tags-"));
const manifest = join(dir, "manifest.json");
const craneCalls = join(dir, "crane-calls");
// `docker buildx imagetools inspect --raw` prints $MANIFEST; crane records its arguments
const stubs = stubCommands({
	docker: `cat "$MANIFEST"`,
	crane: `echo "$*" >> "$CRANE_CALLS"`,
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(stubs, { recursive: true, force: true });
});

const platform = (os, architecture, variant) => ({
	platform: { os, architecture, ...(variant && { variant }) },
});

for (const [jobName, tagsStep] of [
	["docker_publish", "draft_meta"],
	["docker_finalize", "final_meta"],
]) {
	describe(`${jobName}: Publish tags for each platform`, () => {
		const step = findStep(jobName, (s) => s.name === "Publish tags for each platform");

		it("copies supported platforms and skips the others with a warning", () => {
			writeFileSync(
				manifest,
				JSON.stringify({
					manifests: [
						platform("linux", "amd64"),
						platform("linux", "arm", "v7"),
						platform("unknown", "unknown"),
					],
				}),
			);
			writeFileSync(craneCalls, "");
			const result = runBashStep(jobName, step, {
				path: [stubs],
				context: {
					steps: { [tagsStep]: { outputs: { tags: "ghcr.io/o/app:1.2.3" } } },
				},
				env: { MANIFEST: manifest, CRANE_CALLS: craneCalls },
			});
			expect(result.status, result.stderr).to.equal(0);
			expect(readFileSync(craneCalls, "utf8").trim().split("\n")).to.deep.equal([
				"copy ghcr.io/o/app:1.2.3 ghcr.io/o/app:1.2.3-amd64 --platform linux/amd64",
				"copy ghcr.io/o/app:1.2.3 ghcr.io/o/app:1.2.3-arm32v7 --platform linux/arm/v7",
			]);
			expect(result.stdout).to.include(
				"::warning::Unsupported platform: unknown/unknown",
			);
		});
	});
}
