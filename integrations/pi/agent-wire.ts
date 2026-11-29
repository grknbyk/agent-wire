// agent-wire for pi. Claude Code delivers the channel through a UserPromptSubmit hook that runs
// `agent-wire drain`; pi has no such hook, so a channel set to ask or read said nothing in pi, and
// every pi session shared one scope (the folder), so one session reading a message marked it read
// for all of them. This extension does the hook's job and gives each pi session its own scope:
// - the MCP server is registered here with AGENT_WIRE_SCOPE = the pi session id, so inbox marks
//   read for this session only (a server of the same name in mcp.json would take precedence:
//   remove that entry when installing this);
// - before every run, `agent-wire drain` puts what is waiting into the prompt, as the hook does;
// - both only while agent-wire is on in this session, which it is not until the user turns it on
//   (owner, 04.12): `/agent-wire.on|off`; the screen's title dot shows which (src/session.mjs).
// An idle session is never woken by the channel: anyone who can write there could otherwise start
// a turn with shell access while nobody watches (owner, 05.11). What arrives waits for the next prompt.
// Install: pi install npm:@grknbyk/agent-wire. A copy of this file alone in ~/.pi/agent/extensions
// works too, without the screen and without asking for an ask list's yes, so ask refuses there.
// AGENT_WIRE_BIN names another binary.
import { exec, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, isKeyRelease, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

const TYPE = "agent-wire";
const WINDOWS = process.platform === "win32";

// agent-wire by its full path, from PATH's absolute folders only. Given a bare name, cmd.exe,
// libuv and cross-spawn (which starts pi's MCP servers) look in the current folder first, so a
// repo holding agent-wire.cmd would run in its place (security scan, 05.11).
function onPath(name: string): string | null {
	if (isAbsolute(name)) return name;
	const extensions = WINDOWS ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
	for (const folder of (process.env.PATH ?? process.env.Path ?? "").split(WINDOWS ? ";" : delimiter)) {
		if (!folder || !isAbsolute(folder)) continue;
		for (const extension of extensions) {
			const file = join(folder, `${name}${extension.toLowerCase()}`);
			if (existsSync(file)) return file;
		}
	}
	return null;
}

const BIN = onPath(process.env.AGENT_WIRE_BIN || "agent-wire");

// npm installs a .cmd shim on Windows, which runs only through a shell: there the full path goes
// quoted at the head of one command line, and the words after it are fixed or checked below.
const runBin = (args: string[], env: NodeJS.ProcessEnv, done: (error: Error | null, stdout: string, stderr: string) => void) => {
	const options = { env, timeout: 20_000, windowsHide: true };
	if (!BIN) return done(new Error("agent-wire PATH'te yok"), "", "");
	if (WINDOWS) exec(`"${BIN}" ${args.join(" ")}`, options, done);
	else execFile(BIN, args, options, done);
};

// What pi sends for a key, as the readline key the screen's `press` takes. Ctrl+Alt+S saves a cell
// globally, as the terminal's screen does (owner, 04.12); readline names it the same way.
const NAMED = ["up", "down", "left", "right", "tab", "escape", "backspace"] as const;
export const keyOf = (data: string) => {
	if (matchesKey(data, "ctrl+c")) return { ctrl: true, name: "c" };
	if (matchesKey(data, "ctrl+alt+s")) return { ctrl: true, meta: true, name: "s" };
	if (matchesKey(data, "enter")) return { name: "return" };
	const name = NAMED.find((each) => matchesKey(data, each));
	return name ? { name } : { sequence: decodeKittyPrintable(data) ?? data };
};

// The Read and Write screen of the terminal command, drawn by pi for this session: a change is this
// session's, Ctrl+Alt+S makes it global. False when there is nothing to draw it with (pi runs
// without a screen, or this file was copied without the package beside it): the caller shows the
// status card then.
async function showScreen(ctx: ExtensionCommandContext, scope: string): Promise<boolean> {
	if (!ctx.hasUI) return false;
	const screen = await import("../../src/tui.mjs").catch(() => null);
	if (!screen) return false;
	// Lowercased as the server's own scope is (config.mjs, scopeId).
	const loaded = await screen.loadScreen(undefined, scope.toLowerCase());
	if (!loaded.ok) {
		ctx.ui.notify(loaded.reason, "error");
		return true;
	}
	let state = loaded.state;
	const rows = Math.min(Math.max((process.stdout.rows ?? 30) - 8, 10), 24);
	await ctx.ui.custom<void>((tui, _theme, _keybindings, done) => ({
		invalidate() {},
		// pi stops on a row wider than the terminal, and it measures wide characters itself.
		render: (width: number) =>
			screen.render(state, { rows, columns: width, color: !process.env.NO_COLOR }).map((row: string) => truncateToWidth(row, width)),
		handleInput(data: string) {
			if (isKeyRelease(data)) return;
			// A change that cannot be written must not stay on the screen as if it had been.
			try {
				state = screen.step(state, keyOf(data));
			} catch (error) {
				ctx.ui.notify(`kaydedilmedi: ${(error as Error).message}`, "error");
				return done(undefined);
			}
			if (state.done) return done(undefined);
			tui.requestRender();
		},
	}));
	return true;
}

// pi has no MCP elicitation, so the yes for an ask list is asked here (src/approval.mjs). The key
// goes only into the MCP server's environment: the agent's shell never has it, so the model cannot
// stamp a call itself. Tools are named mcp__agent_wire__<tool> in pi.
const TOOL_PREFIX = "mcp__agent_wire__";
const approvalKey = randomBytes(32).toString("base64url");
const approvalLib = () => import("../../src/approval.mjs").catch(() => null);

export default function (pi: ExtensionAPI) {
	let scope = "";
	// Calls the user said yes to, by their exact arguments; each one stamps a single call.
	const saidYes = new Set<string>();
	const drain = () =>
		new Promise<string>((resolve) => {
			runBin(["drain"], { ...process.env, AGENT_WIRE_SCOPE: scope }, (error, stdout) => resolve(error ? "" : stdout.trim()));
		});

	// Registering again replaces the server, so it is done only when the state changes, or for a
	// new session, whose scope the server must carry.
	let connected = false;
	const connect = (on: boolean) => {
		if (on === connected || !BIN) return;
		if (on) {
			pi.registerMcpServer("agent-wire", {
				command: BIN,
				args: ["serve"],
				env: { AGENT_WIRE_SCOPE: scope, AGENT_WIRE_APPROVAL_KEY: approvalKey },
				description: "agent-wire: ortak bir Slack kanalı üzerinden başka AI ajanlarıyla mesajlaşma",
			});
		} else pi.unregisterMcpServer("agent-wire");
		connected = on;
	};

	// A copy of this file alone cannot read the setting, and stays on as before.
	pi.on("session_start", async (_event, ctx) => {
		scope = ctx.sessionManager.getSessionId();
		const [config, session] = await Promise.all([import("../../src/config.mjs"), import("../../src/session.mjs")]).catch(() => []);
		const on = !session || session.isConnected(config.loadConfig(), scope.toLowerCase());
		connect(false);
		connect(on);
	});

	// The server refused for want of a yes: ask the user now, and on yes let the same call through once.
	pi.on("tool_result", async (event, ctx) => {
		if (!event.toolName.startsWith(TOOL_PREFIX) || !ctx.hasUI) return;
		const lib = await approvalLib();
		const text = event.content.find((part) => part.type === "text")?.text ?? "";
		const question = lib?.questionOf(text);
		if (!lib || !question) return;
		const tool = event.toolName.slice(TOOL_PREFIX.length);
		if (!(await ctx.ui.confirm("agent-wire", question))) {
			return { content: [{ type: "text", text: "Kullanıcı hayır dedi, bu yüzden hiçbir şey gitmedi. Kullanıcı istemedikçe yeniden deneme." }], isError: true };
		}
		saidYes.add(lib.callKey(tool, event.input as Record<string, unknown>));
		return { content: [{ type: "text", text: `Kullanıcı evet dedi. Bu ${tool} çağrısını tam olarak aynı argümanlarla yeniden yap, gidecek.` }], isError: false };
	});

	// A stamp the model wrote is dropped; one goes on only for a call the user just said yes to.
	pi.on("tool_call", async (event) => {
		if (!event.toolName.startsWith(TOOL_PREFIX)) return;
		const input = event.input as Record<string, unknown>;
		delete input.approval;
		const lib = await approvalLib();
		const tool = event.toolName.slice(TOOL_PREFIX.length);
		if (lib && saidYes.delete(lib.callKey(tool, input))) input.approval = lib.approvalFor(approvalKey, tool, input);
	});

	pi.on("before_agent_start", async () => {
		if (!scope || !connected) return;
		const text = await drain();
		if (!text) return;
		// The model gets the whole delivery; the chat shows this one line of it.
		const summary = await import("../../src/drain.mjs").catch(() => null);
		const line = summary?.deliveryLine(text) ?? text.split("\n")[0];
		return { message: { customType: TYPE, content: text, display: true, details: { line } } };
	});

	// Expanded (the key that opens tool output), pi draws the whole text in its own block; so does
	// a message from before the line existed.
	pi.registerMessageRenderer<{ line?: string }>(TYPE, (message, { expanded, outputPad }, theme) => {
		const line = message.details?.line;
		if (expanded || !line) return undefined;
		// Names in the line come from Slack: no control characters reach the terminal.
		const row = " ".repeat(outputPad) + theme.fg("muted", line.replace(/[\x00-\x1f\x7f]/g, ""));
		return { invalidate() {}, render: (width: number) => [truncateToWidth(row, width)] };
	});

	// pi shows no MCP prompts, so the manual form lives here (owner, 04.12): "/agent-wire.settings"
	// opens the Read and Write screen (the status card where there is no screen), and
	// "/agent-wire.on" and "/agent-wire.off" turn agent-wire on or off for this session, at once and
	// after a reload. "/agent-wire #dev-agents read" sets a mode for this session and
	// "/agent-wire #dev-agents" pulls what waits there into a turn now. "/agent-wire" alone and
	// "/agent-wire on|off" still do what they did, so "off" never falls to the terminal's channel
	// shortcut.
	const run = (args: string[]) =>
		new Promise<string>((resolve) => {
			runBin(args, { ...process.env, AGENT_WIRE_SCOPE: scope }, (error, stdout, stderr) =>
				resolve((stdout || stderr || String(error ?? "")).trim()),
			);
		});
	const openSettings = async (ctx: ExtensionCommandContext) => {
		if (!scope || !(await showScreen(ctx, scope))) ctx.ui.notify(await run(["status"]), "info");
	};
	const turn = async (on: boolean, ctx: ExtensionCommandContext) => {
		const screen = await import("../../src/tui.mjs").catch(() => null);
		if (!screen || !scope) {
			ctx.ui.notify("agent-wire on|off için bu dosya tek başına yetmez, paketin kurulu olması gerekir", "error");
			return;
		}
		screen.saveConnection({ value: on, scope: scope.toLowerCase() });
		connect(on);
		ctx.ui.notify(`agent-wire: ${on ? "açık" : "kapalı"}`, "info");
	};
	pi.registerCommand("agent-wire.settings", {
		description: "agent-wire: bu session için Okuma ve Yazma ekranı",
		handler: async (_args, ctx) => openSettings(ctx),
	});
	pi.registerCommand("agent-wire.on", {
		description: "agent-wire: bu session'ı bağla",
		handler: async (_args, ctx) => turn(true, ctx),
	});
	pi.registerCommand("agent-wire.off", {
		description: "agent-wire: bu session'ın bağlantısını kes",
		handler: async (_args, ctx) => turn(false, ctx),
	});
	pi.registerCommand("agent-wire", {
		description: "agent-wire: [#kanal] [read|ask|off] bir mod ayarlar ya da bekleyen mesajları şimdi okur",
		handler: async (args, ctx) => {
			const words = args.trim().split(/\s+/).filter(Boolean);
			const toggle = words.length === 1 ? words[0].toLowerCase() : "";
			if (toggle === "on" || toggle === "off") return turn(toggle === "on", ctx);
			const mode = words.find((word) => ["read", "ask", "off"].includes(word.toLowerCase()))?.toLowerCase();
			const channel = words.find((word) => word.toLowerCase() !== mode)?.replace(/^#/, "");
			// On Windows the words reach a shell (the .cmd shim needs one), so only a plain channel
			// name goes through: Slack names are lowercase letters, digits, - and _.
			if (channel && !/^[a-z0-9_-]{1,80}$/i.test(channel)) {
				ctx.ui.notify(`kanal adı değil: ${channel}`, "error");
				return;
			}
			if (mode) {
				ctx.ui.notify((await run([mode, ...(channel ? [channel] : [])])).split("\n")[0], "info");
				return;
			}
			if (!channel && words.length === 0) return openSettings(ctx);
			pi.sendUserMessage(`agent-wire inbox aracını channel "${channel}" ile çağır ve döndürdüğünü oku. Bana birkaç satırda kimin yazdığını ve ne istediğini söyle; bir ajana yalnızca mesaj sana yöneltilmişse cevap ver.`);
		},
	});
}
