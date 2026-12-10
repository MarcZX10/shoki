import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import dotenv from "dotenv";
import { GeminiAgent } from "./agent.js";
import { SecretRedactor, ToolRegistry } from "./tools.js";
import { TerminalUI } from "./ui.js";

const VERSION = "0.1.0";
const DEFAULT_MODEL = "gemini-3.8-flash";

function parseArgs(argv) {
  const options = { workspace: process.cwd(), model: process.env.SHOKI_MODEL || DEFAULT_MODEL };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-V") options.version = true;
    else if (arg === "--workspace" && argv[index + 1]) options.workspace = argv[++index];
    else if (arg === "--model" && argv[index + 1]) options.model = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`shoki ${VERSION} - Gemini terminal agent with local workspace tools

Usage: shoki [options]

Options:
  --workspace <path>  Workspace root (default: current directory)
  --model <name>      Gemini model (default: ${DEFAULT_MODEL})
  -h, --help          Show help
  -V, --version       Show version

Interactive terminals open the full-screen Shoki interface; piped input uses the line interface.
Read-only inspection commands may run automatically; other commands ask first.`);
}

async function askApproval(rl, program, args, cwd, redactor, ui) {
  ui.notice("Approval required before this command runs:");
  ui.print(`  program: ${redactor.redact(program)}\n  args: ${redactor.redact(JSON.stringify(args))}\n  cwd: ${cwd}`);
  try {
    const answer = await rl.question("Run it? [y/N] ");
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } catch {
    ui.print("Command not approved.");
    return false;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }
  if (options.version) {
    console.log(`shoki ${VERSION}`);
    return;
  }

  const workspace = await import("node:fs/promises").then(({ realpath }) => realpath(path.resolve(options.workspace)));
  const envFile = path.join(workspace, ".env");
  dotenv.config({ path: envFile, override: false, quiet: true });
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("No Gemini API key found. Set GEMINI_API_KEY in the environment or workspace .env file.");
  }

  const environmentSecrets = Object.entries(process.env)
    .filter(([name]) => /(?:KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL)/i.test(name))
    .map(([, value]) => value)
    .filter(Boolean);
  const redactor = new SecretRedactor([apiKey, ...environmentSecrets]);
  if (stdin.isTTY && stdout.isTTY) {
    const { runTui } = await import("./tui.js");
    await runTui({ apiKey, model: options.model, workspace, redactor, version: VERSION });
    return;
  }
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ui = new TerminalUI({ output: stdout, errorOutput: process.stderr, redactor });
  const announce = (message) => ui.notice(message);
  const tools = new ToolRegistry({
    workspace,
    redactor,
    approveCommand: (program, args, cwd) => askApproval(rl, program, args, cwd, redactor, ui),
    announce,
  });
  const agent = new GeminiAgent({ apiKey, model: options.model, tools, onEvent: (event) => ui.handleAgentEvent(event) });

  ui.start({
    version: VERSION,
    model: redactor.redact(options.model),
    workspace,
    maxToolTurns: agent.maxToolTurns,
    maxFunctionCalls: agent.maxFunctionCalls,
  });
  ui.print("Tools: list files, read files, search text, run commands. Credential files are blocked. Type /help for controls.");

  try {
    while (true) {
      let prompt;
      try {
        prompt = (await rl.question(ui.inputPrompt(agent.model))).trim();
      } catch {
        ui.print("Goodbye.");
        break;
      }
      if (!prompt) continue;
      const command = prompt.toLowerCase();
      if (["/quit", "/exit"].includes(command)) {
        ui.print("Goodbye.");
        break;
      }
      if (command === "/help") {
        printInteractiveHelp(ui);
        continue;
      }
      if (command === "/clear") {
        agent.clear();
        ui.print("Conversation cleared.");
        continue;
      }
      if (command === "/status") {
        ui.status({
          model: agent.model,
          workspace,
          conversationMessages: agent.history.length,
          maxToolTurns: agent.maxToolTurns,
          maxFunctionCalls: agent.maxFunctionCalls,
        });
        continue;
      }
      if (command === "/tools") {
        printToolPolicy(ui);
        continue;
      }
      if (command === "/model" || command.startsWith("/model ")) {
        const requestedModel = prompt.slice("/model".length).trim();
        if (!requestedModel) {
          ui.print(`Current model: ${agent.model}\nUsage: /model <Gemini model name>`);
        } else if (requestedModel.length > 120 || /\s/.test(requestedModel)) {
          ui.print("Model name must be a single value of at most 120 characters.");
        } else {
          agent.setModel(requestedModel);
          ui.print(`Model set to ${redactor.redact(agent.model)}. This applies to the next request.`);
        }
        continue;
      }
      try {
        const answer = await agent.ask(prompt);
        ui.answer(answer);
      } catch (error) {
        const status = Number(error?.status);
        if (status === 503) {
          ui.error("Gemini is temporarily unavailable (HTTP 503), even after SDK retries. Try again shortly.");
        } else if (status === 429) {
          ui.error("Gemini's rate or quota limit remained active after a 60-second wait and one retry (HTTP 429). Check AI Studio usage; some quota windows last longer than a minute.");
        } else if (status === 401 || status === 403) {
          ui.error(`Gemini rejected the request (HTTP ${status}). Check the API key and model access.`);
        } else {
          const suffix = status ? ` (HTTP ${status})` : ` (${error?.name || "request error"})`;
          ui.error(`Gemini request failed${suffix}. The SDK retries transient errors; check model access and connection.`);
        }
      }
    }
  } finally {
    ui.close();
    rl.close();
  }
}

function printInteractiveHelp(ui) {
  ui.print(`Enter a request and Shoki can inspect workspace files or propose commands.

Interactive controls:
  /help               Show this help
  /status             Show model, workspace, and conversation size
  /model [name]       Show or change the Gemini model for the next request
  /tools              Show available tools and approval rules
  /clear              Clear the current conversation
  /quit, /exit        Exit Shoki

Tool safety:
  File tools stay inside the selected workspace and block common credential files.
  A narrow read-only command list runs automatically. Other commands need approval.`);
}

function printToolPolicy(ui) {
  ui.print(`Available tools:
  list_files   List a workspace directory (up to 100 entries)
  read_file    Read a UTF-8 workspace file (up to 100 KB)
  search_text  Search workspace text (up to 5,000 files / 100 matches)
  run_command  Run a program with separate arguments; never through a shell

Policy:
  Paths resolve inside the selected workspace. Credential files are blocked.
  pwd, ls, dir, cat, head, tail, rg, grep, and selected git inspection commands
  can run automatically. Other commands require your explicit approval.
  Commands have a 30-second timeout and capped output. The Gemini key and values
  from secret-named environment variables are redacted before tool results return.`);
}
