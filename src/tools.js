import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const MAX_TOOL_TURNS = 8;
export const MAX_FUNCTION_CALLS = 16;
const MAX_FILE_BYTES = 100_000;
const MAX_RESULTS = 100;
const MAX_SEARCH_FILES = 5_000;
const MAX_OUTPUT_BYTES = 16_000;
const COMMAND_TIMEOUT_MS = 30_000;
const SKIP_DIRS = new Set([".git", ".venv", "venv", "target", "node_modules", "__pycache__", "build", "dist"]);
const SAFE_COMMANDS = new Set(["pwd", "ls", "dir", "cat", "head", "tail", "rg", "grep", "git"]);
const SAFE_GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show"]);

export class SecretRedactor {
  constructor(values = []) {
    this.values = [...new Set(values.filter((value) => typeof value === "string" && value.length >= 4))]
      .sort((left, right) => right.length - left.length);
  }

  redact(value) {
    let text = String(value);
    for (const secret of this.values) text = text.split(secret).join("[REDACTED]");
    return text;
  }
}

export class ToolRegistry {
  constructor({ workspace, redactor, approveCommand, announce }) {
    this.workspace = workspace;
    this.redactor = redactor;
    this.approveCommand = approveCommand;
    this.announce = announce;
  }

  async resolvePath(value) {
    if (typeof value !== "string") throw new Error("Path must be a string.");
    const candidate = path.resolve(this.workspace, value);
    let resolved;
    try {
      resolved = await fs.realpath(candidate);
    } catch {
      throw new Error("Path does not exist or cannot be resolved.");
    }
    if (!isInside(this.workspace, resolved)) throw new Error("Path is outside the selected workspace.");
    return resolved;
  }

  async listFiles(args = {}) {
    const directory = await this.resolvePath(args.path ?? ".");
    if (isSensitivePath(directory)) throw new Error("Sensitive paths are not available through file tools.");
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const visible = entries
      .filter((entry) => !entry.isSymbolicLink() && !isSensitivePath(entry.name) && !SKIP_DIRS.has(entry.name.toLowerCase()))
      .sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name))
      .slice(0, MAX_RESULTS)
      .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }));
    return {
      path: path.relative(this.workspace, directory) || ".",
      entries: visible,
      truncated: entries.filter((entry) => !entry.isSymbolicLink() && !isSensitivePath(entry.name)).length > MAX_RESULTS,
    };
  }

  async readFile(args = {}) {
    const file = await this.resolvePath(args.path);
    if (isSensitivePath(file)) throw new Error("Sensitive files such as .env are not available through file tools.");
    const metadata = await fs.stat(file);
    if (!metadata.isFile()) throw new Error("The requested path is not a file.");
    if (metadata.size > MAX_FILE_BYTES) throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte limit.`);
    const content = await fs.readFile(file, "utf8");
    return { path: path.relative(this.workspace, file), content: this.redactor.redact(content) };
  }

  async searchText(args = {}) {
    const query = args.query;
    if (typeof query !== "string" || !query) throw new Error("Search query cannot be empty.");
    const base = await this.resolvePath(args.path ?? ".");
    if (isSensitivePath(base)) throw new Error("Sensitive paths are not available through file tools.");
    const baseStat = await fs.stat(base);
    if (baseStat.isFile()) {
      if (baseStat.size > MAX_FILE_BYTES) throw new Error(`File exceeds the ${MAX_FILE_BYTES}-byte limit.`);
      const text = await fs.readFile(base, "utf8");
      const matches = text.split(/\r?\n/).flatMap((line, index) => line.toLocaleLowerCase().includes(query.toLocaleLowerCase())
        ? [{ path: path.relative(this.workspace, base), line: index + 1, text: this.redactor.redact([...line].slice(0, 500).join("")) }]
        : []).slice(0, MAX_RESULTS);
      return { matches, truncated: matches.length >= MAX_RESULTS };
    }
    if (!baseStat.isDirectory()) throw new Error("Search path is not a file or directory.");
    const matches = [];
    let filesSeen = 0;
    const pending = [base];
    while (pending.length && filesSeen < MAX_SEARCH_FILES && matches.length < MAX_RESULTS) {
      const current = pending.pop();
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || isSensitivePath(entry.name)) continue;
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name.toLowerCase())) pending.push(path.join(current, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        filesSeen += 1;
        const file = path.join(current, entry.name);
        let metadata;
        try {
          metadata = await fs.stat(file);
          if (metadata.size > MAX_FILE_BYTES) continue;
          const text = await fs.readFile(file, "utf8");
          const lines = text.split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            if (lines[index].toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
              matches.push({
                path: path.relative(this.workspace, file),
                line: index + 1,
                text: this.redactor.redact([...lines[index]].slice(0, 500).join("")),
              });
              if (matches.length >= MAX_RESULTS) break;
            }
          }
        } catch {
          continue;
        }
        if (filesSeen >= MAX_SEARCH_FILES || matches.length >= MAX_RESULTS) break;
      }
    }
    return { matches, truncated: filesSeen >= MAX_SEARCH_FILES || matches.length >= MAX_RESULTS };
  }

  async runCommand(args = {}) {
    const program = args.program;
    const rawArgs = args.args ?? [];
    if (typeof program !== "string" || !program || program.length > 256 || program.includes("\0")) {
      throw new Error("Command program is invalid.");
    }
    if (!Array.isArray(rawArgs) || rawArgs.length > 128 || rawArgs.some((item) => typeof item !== "string" || item.length > 8192 || item.includes("\0"))) {
      throw new Error("Command arguments must be at most 128 strings, each under 8192 characters.");
    }
    const argv = rawArgs.map(expandHomePathArgument);
    const cwd = await this.resolvePath(args.cwd ?? ".");
    const stat = await fs.stat(cwd);
    if (!stat.isDirectory()) throw new Error("Command working directory is not a directory.");

    const name = path.basename(program).toLowerCase();
    let automatic = !program.includes("/") && !program.includes("\\") && SAFE_COMMANDS.has(name);
    if (name === "git") automatic &&= SAFE_GIT_SUBCOMMANDS.has(argv[0]?.toLowerCase());
    if (["rg", "grep"].includes(name) && argv.some((item) => ["--hidden", "--no-ignore", "--pre", "-r", "-R", "--recursive"].includes(item))) automatic = false;
    if (argv.some(referencesSensitive) || await referencesOutside(argv, cwd, this.workspace)) automatic = false;

    if (!automatic && !(await this.approveCommand(program, argv, cwd))) {
      return { status: "denied", message: "The user did not approve this command." };
    }
    this.announce(`Running ${automatic ? "read-only" : "approved"} command in ${cwd}: ${program} ${JSON.stringify(argv)}`);
    return this.spawnCommand(program, argv, cwd);
  }

  spawnCommand(program, argv, cwd) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(program, argv, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const code = error?.code || "spawn error";
        resolve({
          status: "failed",
          code,
          program,
          platform: process.platform,
          message: `Could not start '${program}' on ${process.platform} (${code}).`,
        });
        return;
      }

      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let truncated = false;
      let timedOut = false;
      let interrupted = false;
      let settled = false;
      let spawnError = false;
      const capture = (current, chunk) => {
        const remaining = Math.max(0, MAX_OUTPUT_BYTES - current.length);
        const kept = chunk.subarray(0, remaining);
        if (kept.length < chunk.length) truncated = true;
        return Buffer.concat([current, kept]);
      };
      child.stdout.on("data", (chunk) => { stdout = capture(stdout, chunk); });
      child.stderr.on("data", (chunk) => { stderr = capture(stderr, chunk); });
      const onSigint = () => {
        interrupted = true;
        child.kill("SIGINT");
      };
      process.on("SIGINT", onSigint);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, COMMAND_TIMEOUT_MS);
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.off("SIGINT", onSigint);
        resolve(result);
      };
      child.on("error", (error) => {
        spawnError = true;
        const code = error?.code || "spawn error";
        finish({
          status: "failed",
          code,
          program,
          platform: process.platform,
          message: code === "ENOENT"
            ? `Executable '${program}' was not found or could not start on ${process.platform} (ENOENT). Try another available command or a compatible Shoki tool.`
            : `Could not start '${program}' on ${process.platform} (${code}).`,
        });
      });
      child.on("close", (code) => {
        if (spawnError) return;
        let output = Buffer.concat([stdout, stderr.length ? Buffer.from(`\n${stderr}`) : Buffer.alloc(0)]).toString("utf8");
        if (output.length > MAX_OUTPUT_BYTES) truncated = true;
        output = this.redactor.redact(output).slice(0, MAX_OUTPUT_BYTES);
        if (timedOut) finish({ status: "timeout", seconds: COMMAND_TIMEOUT_MS / 1000, output, truncated });
        else if (interrupted) finish({ status: "interrupted", message: "Command interrupted by the user.", output, truncated });
        else finish({ status: "completed", exit_code: code, output, truncated });
      });
    });
  }

  async execute(name, args) {
    try {
      if (name === "list_files") return await this.listFiles(args);
      if (name === "read_file") return await this.readFile(args);
      if (name === "search_text") return await this.searchText(args);
      if (name === "run_command") return await this.runCommand(args);
      return { error: `Unknown tool: ${name}` };
    } catch (error) {
      return { error: this.redactor.redact(error?.message || "Tool failed.") };
    }
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function isSensitivePath(value) {
  const parts = path.normalize(String(value)).split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase());
  return parts.some((name) => name === ".env" || name.startsWith(".env.")
    || [".ssh", ".aws", ".azure", ".gnupg"].includes(name)
    || /\.(pem|p12|pfx|key|keystore)$/.test(name)
    || /(^|[._-])(secret|credential|credentials|token)([._-]|$)/.test(name));
}

function referencesSensitive(value) {
  const pathValue = value.includes("=") ? value.split("=").at(-1) : value;
  return pathValue.split(/[;,]/).some(isSensitivePath);
}

async function referencesOutside(argv, cwd, root) {
  for (const original of argv) {
    const value = original.includes("=") ? original.split("=").at(-1) : original;
    const candidate = path.resolve(cwd, value);
    if (!isInside(root, candidate)) return true;
    try {
      const real = await fs.realpath(candidate);
      if (!isInside(root, real)) return true;
    } catch {
      // Non-path arguments do not resolve to files; traversal was checked lexically above.
    }
  }
  return false;
}

function expandHomePathArgument(value) {
  const equals = value.indexOf("=");
  const prefix = equals >= 0 ? value.slice(0, equals + 1) : "";
  const candidate = value.slice(prefix.length);
  if (candidate !== "~" && !candidate.startsWith("~/") && !candidate.startsWith("~\\")) return value;
  const remainder = candidate.slice(1).replace(/^[/\\]/, "");
  return `${prefix}${path.resolve(os.homedir(), remainder)}`;
}

export function functionDeclarations() {
  return [
    {
      name: "list_files",
      description: "List non-sensitive files and directories directly inside a workspace directory.",
      parametersJsonSchema: {
        type: "object",
        properties: { path: { type: "string", description: "Workspace-relative directory; defaults to the workspace root." } },
      },
    },
    {
      name: "read_file",
      description: "Read a UTF-8 text file within the workspace. Sensitive credential files are blocked.",
      parametersJsonSchema: {
        type: "object",
        properties: { path: { type: "string", description: "Workspace-relative file path." } },
        required: ["path"],
      },
    },
    {
      name: "search_text",
      description: "Search UTF-8 text files in the workspace, excluding credential files and generated directories.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text to find, case-insensitively." },
          path: { type: "string", description: "Workspace-relative directory or file; defaults to workspace root." },
        },
        required: ["query"],
      },
    },
    {
      name: "run_command",
      description: "Run a program using structured arguments in a workspace directory. Narrow read-only commands run automatically; all other commands require user approval.",
      parametersJsonSchema: {
        type: "object",
        properties: {
          program: { type: "string", description: "Executable name, such as rg, git, or node." },
          args: { type: "array", items: { type: "string" }, description: "Each item is a separate argument." },
          cwd: { type: "string", description: "Workspace-relative working directory; defaults to workspace root." },
        },
        required: ["program"],
      },
    },
  ];
}
