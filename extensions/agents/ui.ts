/** Text formatting shared by tool results, status lines, and the viewer. */

export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** One line of text, at most `max` characters. */
export function oneLine(text: string, max = 80): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function firstLine(text: string, max = 80): string {
	return oneLine(text.split("\n").find((line) => line.trim()) ?? "", max);
}

/** A tool call as one short line, like Pi's own tool rendering. */
export function toolLine(name: string, args: unknown, max = 60): string {
	const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const value = (key: string) => (typeof input[key] === "string" ? input[key] as string : "");
	switch (name) {
		case "bash": return oneLine(`$ ${value("command")}`, max);
		case "read": case "edit": case "write": case "ls": return oneLine(`${name} ${value("path") || value("file_path")}`, max);
		case "grep": case "ffgrep": return oneLine(`${name} /${value("pattern")}/`, max);
		case "find": case "fffind": return oneLine(`${name} ${value("pattern")}`, max);
		case "ask": return oneLine(`ask "${value("question")}"`, max);
		default: return oneLine(`${name} ${JSON.stringify(input)}`, max);
	}
}
