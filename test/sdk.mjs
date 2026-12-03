import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Loads pi-ai from the Pi install that PI_BTW_TEST_SDK points into. */
export async function loadPiAi() {
	const sdk = process.env.PI_BTW_TEST_SDK;
	const path = sdk.startsWith("file:") ? fileURLToPath(sdk) : sdk;
	// Homebrew nests pi-ai inside pi-coding-agent; Pi's own installer puts it beside it.
	for (const relative of ["../node_modules/@earendil-works/pi-ai/dist/index.js", "../../pi-ai/dist/index.js"]) {
		const url = new URL(relative, pathToFileURL(path));
		if (existsSync(url)) return import(url.href);
	}
	throw new Error("Cannot find @earendil-works/pi-ai next to PI_BTW_TEST_SDK");
}
