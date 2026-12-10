import os from "node:os";
import process from "node:process";

const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  cyan: "\u001b[36m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  red: "\u001b[31m",
  blue: "\u001b[34m",
};

export class TerminalUI {
  constructor({ output = process.stdout, errorOutput = process.stderr, redactor }) {
    this.output = output;
    this.errorOutput = errorOutput;
    this.redactor = redactor;
    this.color = Boolean(output.isTTY && process.env.NO_COLOR === undefined);
    this.startedAt = Date.now();
    this.metrics = {
      requests: 0,
      apiCalls: 0,
      toolCalls: 0,
      rateLimitWaits: 0,
      totalTokens: 0,
      lastApiMs: null,
      lastTool: null,
      lastToolStatus: null,
    };
    this.spinnerTimer = null;
    this.spinnerFrame = 0;
    this.spinnerLabel = "";
    this.cooldownTimer = null;
    this.cooldownEndsAt = 0;
    this.recentRequests = [];
    this.activeRequestRecord = null;
  }

  style(value, ...styles) {
    const text = String(value);
    if (!this.color) return text;
    return `${styles.map((style) => ANSI[style]).join("")}${text}${ANSI.reset}`;
  }

  start({ version, model, workspace, maxToolTurns, maxFunctionCalls }) {
    const width = Math.max(50, Math.min(this.output.columns || 80, 100));
    const title = ` shoki ${version} `;
    const rule = "─".repeat(Math.max(0, width - title.length - 3));
    const where = this.fit(`workspace  ${workspace}`, width - 4);
    const settings = this.fit(`model      ${model}   ·   ${os.platform()}   ·   ${os.arch()}`, width - 4);
    const footer = this.fit(`${maxToolTurns} rounds / ${maxFunctionCalls} tools per request   ·   /help  /status  /tools  /quit`, width - 4);
    this.write(this.style(`╭─${title}${rule}╮`, "cyan", "bold"));
    this.write(`│ ${this.style(settings, "blue")} │`);
    this.write(`│ ${this.style(where, "dim")} │`);
    this.write(this.style(`╰─ ${footer}${"─".repeat(Math.max(0, width - footer.length - 4))}╯`, "dim"));
    this.write("Read-only inspection can run automatically; other commands ask for approval.");
  }

  inputPrompt(model) {
    return `\nyou [${this.redact(model)}] > `;
  }

  handleAgentEvent(event) {
    if (event.type === "rate_limit_wait") {
      this.stopSpinner();
      this.metrics.rateLimitWaits += 1;
      this.startCooldown(event.seconds);
      return;
    }
    if (event.type === "rate_limit_retry") {
      this.stopCooldown();
      this.write(`${this.style("retry", "yellow", "bold")} Sending the request again.`);
      return;
    }
    if (event.type === "request_start") {
      this.metrics.requests += event.turn === 1 && event.attempt === 1 ? 1 : 0;
      this.metrics.apiCalls += 1;
      this.activeRequestRecord = { at: Date.now(), tokens: 0, succeeded: false };
      this.recentRequests.push(this.activeRequestRecord);
      this.pruneRecentRequests();
      this.startSpinner(`Gemini · ${event.model} · round ${event.turn}${event.attempt > 1 ? ` · retry ${event.attempt - 1}` : ""}`);
      return;
    }
    if (event.type === "request_complete") {
      this.stopSpinner();
      this.metrics.lastApiMs = event.elapsedMs;
      const tokens = Number(event.usage?.totalTokenCount || 0);
      this.metrics.totalTokens += tokens;
      if (this.activeRequestRecord) {
        this.activeRequestRecord.tokens = tokens;
        this.activeRequestRecord.succeeded = true;
      }
      this.activeRequestRecord = null;
      const recent = this.recentUsage();
      this.write(`${this.style("Gemini", "cyan", "bold")} responded in ${this.duration(event.elapsedMs)}${tokens ? ` · ${tokens} tokens` : ""} · last 60s ${recent.requests} calls / ${recent.tokens} tokens`);
      return;
    }
    if (event.type === "request_error") {
      this.stopSpinner();
      this.metrics.lastApiMs = event.elapsedMs;
      this.activeRequestRecord = null;
      this.write(`${this.style("Gemini error", "red", "bold")} after ${this.duration(event.elapsedMs)} · ${this.redact(event.message)}`);
      return;
    }
    if (event.type === "tool_start") {
      this.metrics.toolCalls += 1;
      this.metrics.lastTool = event.name;
      const args = this.redact(JSON.stringify(event.args || {}));
      this.write(`${this.style("tool", "yellow", "bold")} ${event.name} ${this.fit(args, 180)}`);
      return;
    }
    if (event.type === "tool_complete") {
      const result = event.result || {};
      this.metrics.lastToolStatus = result.status || (result.error ? "error" : "done");
      const detail = result.error || result.message || result.path || this.toolResultDetail(event.name, result);
      this.write(`${this.statusMark(this.metrics.lastToolStatus)} ${event.name} · ${this.duration(event.elapsedMs)}${detail ? ` · ${this.fit(this.redact(detail), 180)}` : ""}`);
      if (event.name === "run_command" && result.output?.trim()) {
        const preview = this.fit(this.redact(result.output.trim().split(/\r?\n/).slice(0, 3).join(" · ")), 240);
        this.write(`  ${this.style(preview, "dim")}`);
      }
    }
  }

  notice(message) {
    this.write(`${this.style("›", "cyan")} ${this.redact(message)}`);
  }

  answer(text) {
    this.write(`${this.style("shoki", "cyan", "bold")} › ${this.redact(text)}`);
    this.write(this.sessionLine());
  }

  status({ model, workspace, conversationMessages, maxToolTurns, maxFunctionCalls }) {
    const elapsed = this.duration(Date.now() - this.startedAt);
    const recent = this.recentUsage();
    this.write(`${this.style("Session", "cyan", "bold")} · ${elapsed} · ${this.metrics.requests} user requests · ${this.metrics.apiCalls} Gemini calls · ${this.metrics.toolCalls} tool calls`);
    this.write(`Model: ${this.redact(model)}
Workspace: ${workspace}
Conversation: ${conversationMessages} messages
Last Gemini call: ${this.metrics.lastApiMs === null ? "none" : this.duration(this.metrics.lastApiMs)}
Total tokens reported: ${this.metrics.totalTokens}
Shoki last 60s: ${recent.requests} Gemini calls, ${recent.tokens} reported tokens
Rate-limit waits: ${this.metrics.rateLimitWaits}
Last tool: ${this.metrics.lastTool || "none"}${this.metrics.lastToolStatus ? ` (${this.metrics.lastToolStatus})` : ""}
Limits: ${maxToolTurns} tool rounds, ${maxFunctionCalls} tool calls per request`);
  }

  print(text = "") {
    this.write(text);
  }

  error(message) {
    this.write(this.style(`shoki error › ${this.redact(message)}`, "red", "bold"));
  }

  close() {
    this.stopSpinner();
    this.stopCooldown();
  }

  startSpinner(label) {
    this.stopSpinner();
    this.spinnerLabel = label;
    if (!this.errorOutput.isTTY || !this.color) {
      this.errorOutput.write(`[working] ${label}…\n`);
      return;
    }
    const frames = ["◐", "◓", "◑", "◒"];
    const render = () => {
      const frame = frames[this.spinnerFrame++ % frames.length];
      this.errorOutput.write(`\r\u001b[2K${this.style(frame, "cyan")} ${this.style(this.spinnerLabel, "dim")}`);
    };
    render();
    this.spinnerTimer = setInterval(render, 100);
    this.spinnerTimer.unref?.();
  }

  stopSpinner() {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = null;
    if (this.spinnerLabel && this.errorOutput.isTTY && this.color) this.errorOutput.write("\r\u001b[2K");
    this.spinnerLabel = "";
  }

  startCooldown(seconds) {
    this.stopCooldown();
    this.cooldownEndsAt = Date.now() + seconds * 1000;
    if (!this.errorOutput.isTTY || !this.color) {
      this.errorOutput.write(`[rate limit] waiting ${seconds}s before retrying automatically\n`);
      return;
    }
    const render = () => {
      const remaining = Math.max(0, Math.ceil((this.cooldownEndsAt - Date.now()) / 1000));
      this.errorOutput.write(`\r\u001b[2K${this.style("429", "yellow", "bold")} rate limited · retrying in ${remaining}s`);
      if (remaining === 0) this.stopCooldown();
    };
    render();
    this.cooldownTimer = setInterval(render, 1000);
    this.cooldownTimer.unref?.();
  }

  stopCooldown() {
    if (this.cooldownTimer) clearInterval(this.cooldownTimer);
    this.cooldownTimer = null;
    if (this.errorOutput.isTTY && this.color && this.cooldownEndsAt) this.errorOutput.write("\r\u001b[2K\n");
    this.cooldownEndsAt = 0;
  }

  sessionLine() {
    const waits = this.metrics.rateLimitWaits ? ` · ${this.metrics.rateLimitWaits} rate-limit waits` : "";
    const recent = this.recentUsage();
    return this.style(`session · ${this.metrics.requests} requests · ${this.metrics.apiCalls} Gemini calls · ${this.metrics.toolCalls} tools · ${this.metrics.totalTokens} tokens · last 60s ${recent.requests} calls / ${recent.tokens} tokens${waits}`, "dim");
  }

  recentUsage(now = Date.now()) {
    this.pruneRecentRequests(now);
    return {
      requests: this.recentRequests.length,
      tokens: this.recentRequests.reduce((total, request) => total + (request.succeeded ? request.tokens : 0), 0),
    };
  }

  pruneRecentRequests(now = Date.now()) {
    const cutoff = now - 60_000;
    this.recentRequests = this.recentRequests.filter((request) => request.at >= cutoff);
  }

  toolResultDetail(name, result) {
    if (name === "list_files") return `${result.entries?.length ?? 0} entries${result.path ? ` in ${result.path}` : ""}`;
    if (name === "read_file") return `${result.content?.length ?? 0} characters${result.path ? ` from ${result.path}` : ""}`;
    if (name === "search_text") return `${result.matches?.length ?? 0} matches`;
    if (result.status) return `${result.status}${result.exit_code === undefined ? "" : ` · exit ${result.exit_code}`}`;
    return "";
  }

  statusMark(status) {
    if (["failed", "error", "timeout", "denied"].includes(status)) return this.style("✗", "red", "bold");
    if (status === "interrupted") return this.style("!", "yellow", "bold");
    return this.style("✓", "green", "bold");
  }

  duration(milliseconds) {
    if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))} ms`;
    return `${(milliseconds / 1000).toFixed(1)} s`;
  }

  fit(value, maxLength) {
    const text = String(value);
    return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  }

  redact(value) {
    return this.redactor?.redact(value) ?? String(value);
  }

  write(text) {
    this.output.write(`${text}\n`);
  }
}
