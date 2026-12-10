import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, render, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import { GeminiAgent } from "./agent.js";
import { SecretRedactor, ToolRegistry } from "./tools.js";

const h = React.createElement;
const SPINNER = ["◐", "◓", "◑", "◒"];

export async function runTui(options) {
  const instance = render(h(ShokiTui, options), {
    alternateScreen: true,
    exitOnCtrlC: false,
  });
  await instance.waitUntilExit();
}

function ShokiTui({ apiKey, model: initialModel, workspace, redactor, version }) {
  const { exit } = useApp();
  const { columns = 80, rows = 24 } = useWindowSize();
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [model, setModel] = useState(initialModel);
  const [messages, setMessages] = useState([]);
  const [activities, setActivities] = useState([]);
  const [busy, setBusy] = useState("");
  const [approval, setApproval] = useState(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [messageOffset, setMessageOffset] = useState(0);
  const [stats, setStats] = useState({ requests: 0, apiCalls: 0, toolCalls: 0, totalTokens: 0, lastApiMs: null, lastTool: "", lastToolStatus: "", rateLimitWaits: 0 });
  const approvalResolver = useRef(null);
  const recentCalls = useRef([]);
  const activeCall = useRef(null);
  const agentRef = useRef(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  const addActivity = useCallback((kind, text) => {
    setActivities((current) => [...current, { kind, text: redactor.redact(text), at: Date.now() }].slice(-100));
  }, [redactor]);

  const onAgentEvent = useCallback((event) => {
    if (event.type === "request_start") {
      const call = { at: Date.now(), tokens: 0, succeeded: false };
      recentCalls.current = [...recentCalls.current.filter((item) => item.at >= Date.now() - 60_000), call];
      activeCall.current = call;
      setStats((current) => ({
        ...current,
        requests: current.requests + (event.turn === 1 && event.attempt === 1 ? 1 : 0),
        apiCalls: current.apiCalls + 1,
      }));
      setBusy(`Gemini · ${event.model} · round ${event.turn}${event.attempt > 1 ? ` · retry ${event.attempt - 1}` : ""}`);
      addActivity("model", `Request · ${event.model} · round ${event.turn}${event.attempt > 1 ? ` · retry ${event.attempt - 1}` : ""}`);
      return;
    }
    if (event.type === "request_complete") {
      const tokens = Number(event.usage?.totalTokenCount || 0);
      if (activeCall.current) {
        activeCall.current.tokens = tokens;
        activeCall.current.succeeded = true;
      }
      activeCall.current = null;
      setStats((current) => ({ ...current, totalTokens: current.totalTokens + tokens, lastApiMs: event.elapsedMs }));
      setBusy("");
      addActivity("success", `Gemini response · ${formatDuration(event.elapsedMs)} · ${tokens} tokens`);
      return;
    }
    if (event.type === "request_error") {
      activeCall.current = null;
      setStats((current) => ({ ...current, lastApiMs: event.elapsedMs }));
      setBusy("");
      addActivity("error", `Gemini error · ${formatDuration(event.elapsedMs)} · ${event.message}`);
      return;
    }
    if (event.type === "rate_limit_wait") {
      const until = Date.now() + event.seconds * 1000;
      setCooldownUntil(until);
      setBusy("Rate limit cooldown");
      setStats((current) => ({ ...current, rateLimitWaits: current.rateLimitWaits + 1 }));
      addActivity("warning", `HTTP 429 · retry in ${event.seconds}s`);
      return;
    }
    if (event.type === "rate_limit_retry") {
      setCooldownUntil(0);
      setBusy("");
      addActivity("warning", "Retrying Gemini request");
      return;
    }
    if (event.type === "tool_start") {
      const args = redactor.redact(JSON.stringify(event.args || {}));
      setStats((current) => ({ ...current, toolCalls: current.toolCalls + 1, lastTool: event.name }));
      setBusy(`Tool · ${event.name}`);
      addActivity("tool", `${event.name} ${truncate(args, Math.max(20, columns - 56))}`);
      return;
    }
    if (event.type === "tool_complete") {
      const detail = toolDetail(event.name, event.result);
      const status = event.result?.status || (event.result?.error ? "error" : "done");
      setStats((current) => ({ ...current, lastToolStatus: status }));
      setBusy("");
      addActivity(["failed", "error", "timeout", "denied"].includes(status) ? "error" : "success", `${event.name} · ${formatDuration(event.elapsedMs)}${detail ? ` · ${detail}` : ""}`);
    }
  }, [addActivity, columns, redactor]);

  const tools = useMemo(() => new ToolRegistry({
    workspace,
    redactor,
    announce: (message) => addActivity("note", message),
    approveCommand: (program, args, cwd) => new Promise((resolve) => {
      approvalResolver.current = resolve;
      setApproval({ program: redactor.redact(program), args: redactor.redact(JSON.stringify(args)), cwd: redactor.redact(cwd) });
      addActivity("approval", `Approval needed · ${redactor.redact(program)} ${redactor.redact(JSON.stringify(args))}`);
    }),
  }), [workspace, redactor, addActivity]);

  const agent = useMemo(() => new GeminiAgent({ apiKey, model: initialModel, tools, onEvent: onAgentEvent }), [apiKey, initialModel, tools, onAgentEvent]);
  agentRef.current = agent;

  const sendPrompt = useCallback(async (prompt) => {
    setMessageOffset(0);
    setMessages((current) => [...current, { role: "you", text: redactor.redact(prompt) }]);
    setBusy("Starting Gemini request");
    try {
      const answer = await agentRef.current.ask(prompt);
      setMessages((current) => [...current, { role: "shoki", text: redactor.redact(answer) }]);
      setBusy("");
    } catch (error) {
      const status = Number(error?.status);
      const message = status === 503
        ? "Gemini is temporarily unavailable (HTTP 503). Try again shortly."
        : status === 429
          ? "Gemini's rate or quota limit remained active after a 60-second wait and one retry (HTTP 429). Some quota windows last longer than a minute."
          : status === 401 || status === 403
            ? `Gemini rejected the request (HTTP ${status}). Check key and model access.`
            : `Gemini request failed${status ? ` (HTTP ${status})` : ` (${error?.name || "request error"})`}.`;
      setMessages((current) => [...current, { role: "error", text: message }]);
      setBusy("");
    }
  }, [redactor]);

  const submitInput = useCallback(async () => {
    if (approval) {
      const accepted = /^(y|yes)$/i.test(input.trim());
      approvalResolver.current?.(accepted);
      approvalResolver.current = null;
      setApproval(null);
      setInput("");
      setCursor(0);
      addActivity(accepted ? "success" : "warning", accepted ? "Command approved" : "Command denied");
      return;
    }
    if (busy) return;
    const prompt = input.trim();
    if (!prompt) return;
    setInput("");
    setCursor(0);
    const command = prompt.toLowerCase();
    if (["/quit", "/exit"].includes(command)) {
      exit();
      return;
    }
    if (command === "/help") {
      setMessages((current) => [...current, { role: "shoki", text: "Ask in plain language. Commands: /help, /status, /model [name], /tools, /clear, /quit. PageUp/PageDown scroll the conversation. Ctrl+C exits." }]);
      return;
    }
    if (command === "/clear") {
      agentRef.current.clear();
      setMessages([{ role: "system", text: "Conversation cleared." }]);
      setMessageOffset(0);
      return;
    }
    if (command === "/status") {
      const recent = recentCalls.current.filter((call) => call.at >= Date.now() - 60_000);
      const tokensLastMinute = recent.reduce((sum, call) => sum + (call.succeeded ? call.tokens : 0), 0);
      setMessages((current) => [...current, {
        role: "system",
        text: `Model: ${model}\nWorkspace: ${workspace}\nRequests: ${stats.requests} · Gemini calls: ${stats.apiCalls} · Tool calls: ${stats.toolCalls}\nLast 60s: ${recent.length} Gemini calls · ${tokensLastMinute} reported tokens\nTotal reported tokens: ${stats.totalTokens}\nLast API call: ${stats.lastApiMs === null ? "none" : formatDuration(stats.lastApiMs)}\nLast tool: ${stats.lastTool || "none"} ${stats.lastToolStatus ? `(${stats.lastToolStatus})` : ""}\nRate-limit waits: ${stats.rateLimitWaits}`,
      }]);
      return;
    }
    if (command === "/tools") {
      setMessages((current) => [...current, { role: "system", text: "Tools: list_files, read_file, search_text, run_command. File tools stay in this workspace. Commands use structured arguments; read-only inspection can run automatically. Other commands, outside paths, and consequential actions require approval." }]);
      return;
    }
    if (command === "/model" || command.startsWith("/model ")) {
      const requestedModel = prompt.slice("/model".length).trim();
      if (!requestedModel) {
        setMessages((current) => [...current, { role: "system", text: `Current model: ${model}. Use /model <name> to change it.` }]);
      } else if (requestedModel.length > 120 || /\s/.test(requestedModel)) {
        setMessages((current) => [...current, { role: "error", text: "Model name must be a single value of at most 120 characters." }]);
      } else {
        agentRef.current.setModel(requestedModel);
        setModel(requestedModel);
        setMessages((current) => [...current, { role: "system", text: `Model set to ${redactor.redact(requestedModel)}.` }]);
      }
      return;
    }
    await sendPrompt(prompt);
  }, [approval, input, busy, addActivity, exit, model, workspace, stats, redactor, sendPrompt]);

  useInput((text, key) => {
    if (key.ctrl && text === "c") {
      if (approvalResolver.current) approvalResolver.current(false);
      approvalResolver.current = null;
      exit();
      return;
    }
    if (key.pageUp) {
      setMessageOffset((offset) => Math.min(messages.length, offset + 4));
      return;
    }
    if (key.pageDown) {
      setMessageOffset((offset) => Math.max(0, offset - 4));
      return;
    }
    if (approval) {
      if (key.return) void submitInput();
      else if (key.escape) {
        approvalResolver.current?.(false);
        approvalResolver.current = null;
        setApproval(null);
        setInput("");
        setCursor(0);
      } else if (key.backspace || key.delete) {
        setInput((value) => value.slice(0, -1));
        setCursor(0);
      } else if (text && !key.ctrl && !key.meta) {
        setInput((value) => value + text);
        setCursor((value) => value + text.length);
      }
      return;
    }
    if (busy) return;
    if (key.return) {
      void submitInput();
      return;
    }
    if (key.backspace) {
      if (cursor > 0) {
        setInput((value) => value.slice(0, cursor - 1) + value.slice(cursor));
        setCursor((value) => value - 1);
      }
      return;
    }
    if (key.delete) {
      setInput((value) => value.slice(0, cursor) + value.slice(cursor + 1));
      return;
    }
    if (key.leftArrow) {
      setCursor((value) => Math.max(0, value - 1));
      return;
    }
    if (key.rightArrow) {
      setCursor((value) => Math.min(input.length, value + 1));
      return;
    }
    if (key.home || (key.ctrl && text === "a")) {
      setCursor(0);
      return;
    }
    if (key.end || (key.ctrl && text === "e")) {
      setCursor(input.length);
      return;
    }
    if (key.ctrl && text === "u") {
      setInput("");
      setCursor(0);
      return;
    }
    if (text && !key.ctrl && !key.meta) {
      setInput((value) => value.slice(0, cursor) + text + value.slice(cursor));
      setCursor((value) => value + text.length);
    }
  });

  usePaste((text) => {
    if (busy && !approval) return;
    if (approval) setInput((value) => value + text.replace(/[\r\n]/g, " "));
    else {
      setInput((value) => value.slice(0, cursor) + text.replace(/[\r\n]/g, " ") + value.slice(cursor));
      setCursor((value) => value + text.replace(/[\r\n]/g, " ").length);
    }
  });

  const wide = columns >= 100;
  const recent = recentCalls.current.filter((call) => call.at >= now - 60_000);
  const tokensLastMinute = recent.reduce((sum, call) => sum + (call.succeeded ? call.tokens : 0), 0);
  const visibleCount = rows < 25 ? 4 : 6;
  const end = Math.max(0, messages.length - messageOffset);
  const visibleMessages = messages.slice(Math.max(0, end - visibleCount), end);
  const activityItems = activities.slice(-8);
  const boxBorder = { borderStyle: "round", borderColor: "#35364a", paddingX: 1 };
  const header = h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "#7c5cff", paddingX: 1 },
    h(Box, { flexDirection: "row", justifyContent: "space-between" },
      h(Text, { bold: true, color: "#b7a5ff" }, "◆ SHOKI"),
      h(Text, { color: "#7dd3fc" }, `${model} · ${version}`)),
    h(Text, { dimColor: true, wrap: "truncate-end" }, workspace));

  const conversation = h(Box, { ...boxBorder, flexDirection: "column", flexGrow: 1, flexBasis: "0%", overflow: "hidden" },
    h(Text, { bold: true, color: "#b7a5ff" }, `CONVERSATION${messageOffset ? ` · older messages (${messageOffset} back)` : ""}`),
    visibleMessages.length === 0
      ? h(Text, { color: "#81839a", marginTop: 1 }, "Start with a request. Shoki will show each model and tool step here.")
      : visibleMessages.map((message, index) => renderMessage(message, index, columns, visibleCount)));

  const sidebar = h(Box, { ...boxBorder, flexDirection: "column", width: wide ? 36 : undefined, height: wide ? undefined : 7, marginLeft: wide ? 1 : 0, marginTop: wide ? 0 : 1, overflow: "hidden" },
    h(Text, { bold: true, color: "#7dd3fc" }, "LIVE ACTIVITY"),
    activityItems.length === 0
      ? h(Text, { color: "#81839a", marginTop: 1 }, "Waiting for your first request")
      : activityItems.map((item, index) => h(Text, { key: `${item.at}-${index}`, wrap: "truncate-end", color: activityColor(item.kind) }, `${clock(item.at)} ${item.text}`)),
    wide ? h(Box, { flexDirection: "column", marginTop: 1, borderTop: true, borderColor: "#35364a", paddingTop: 1 },
      h(Text, { bold: true, color: "#7dd3fc" }, "SESSION"),
      h(Text, { color: "#c6c7d1" }, `requests     ${stats.requests}`),
      h(Text, { color: "#c6c7d1" }, `Gemini calls ${stats.apiCalls}`),
      h(Text, { color: "#c6c7d1" }, `tool calls   ${stats.toolCalls}`),
      h(Text, { color: "#c6c7d1" }, `tokens       ${stats.totalTokens}`),
      h(Text, { color: "#c6c7d1" }, `last 60s     ${recent.length} calls`),
      h(Text, { color: "#c6c7d1" }, `             ${tokensLastMinute} tokens`),
      h(Text, { color: "#c6c7d1" }, `last API     ${stats.lastApiMs === null ? "—" : formatDuration(stats.lastApiMs)}`),
      h(Text, { color: "#c6c7d1" }, `last tool    ${stats.lastTool || "—"}${stats.lastToolStatus ? ` · ${stats.lastToolStatus}` : ""}`),
      stats.rateLimitWaits ? h(Text, { color: "#fbbf24" }, `429 waits     ${stats.rateLimitWaits}`) : null)
      : null);

  const inputLabel = approval ? "APPROVAL" : busy ? `${SPINNER[Math.floor(now / 180) % SPINNER.length]} WORKING` : "YOU";
  const inputPanel = h(Box, { flexDirection: "column", borderStyle: "round", borderColor: approval ? "#fbbf24" : busy ? "#7c5cff" : "#4bd4a8", paddingX: 1, marginTop: 1 },
    h(Text, { bold: true, color: approval ? "#fbbf24" : busy ? "#b7a5ff" : "#4bd4a8" }, inputLabel),
    approval
      ? h(Box, { flexDirection: "column" },
        h(Text, { color: "#fef3c7", wrap: "wrap" }, `Program: ${approval.program}`),
        h(Text, { color: "#fef3c7", wrap: "wrap" }, `Arguments: ${approval.args}`),
        h(Text, { color: "#fef3c7", wrap: "wrap" }, `Working directory: ${approval.cwd}`),
        h(Text, { color: "#fbbf24" }, `Type y + Enter to approve; anything else denies. ${input}`))
      : h(Text, { color: "#f3f4f6", wrap: "truncate-end" }, `${input.slice(0, cursor)}▌${input.slice(cursor) || (input ? "" : "Ask Shoki to inspect, search, explain, or act…")}`),
    cooldownUntil > now ? h(Text, { color: "#fbbf24" }, `Rate limit cooldown · retrying in ${Math.ceil((cooldownUntil - now) / 1000)}s`) : null);

  return h(Box, { flexDirection: "column", width: columns, height: rows, paddingX: 1, paddingY: 0 },
    header,
    h(Box, { flexDirection: wide ? "row" : "column", flexGrow: 1, minHeight: 5, marginTop: 1 }, conversation, sidebar),
    inputPanel,
    h(Box, { marginTop: 0 }, h(Text, { dimColor: true }, "enter send · /help commands · PgUp/PgDn history · Ctrl+C quit  |  File tools stay in workspace; command approvals are shown here")));
}

function renderMessage(message, index, columns, visibleCount) {
  const roleColor = message.role === "you" ? "#4bd4a8" : message.role === "error" ? "#fb7185" : message.role === "system" ? "#fbbf24" : "#7dd3fc";
  const label = message.role === "you" ? "you" : message.role === "error" ? "error" : message.role === "system" ? "info" : "shoki";
  const contentWidth = Math.max(20, columns - 50);
  const lines = clipLines(message.text, contentWidth, visibleCount <= 4 ? 2 : 3);
  return h(Box, { key: `${message.role}-${index}-${message.text.slice(0, 20)}`, flexDirection: "column", marginTop: 1 },
    h(Text, { bold: true, color: roleColor }, label),
    h(Text, { color: "#e4e4eb" }, lines));
}

function clipLines(text, width, maxLines) {
  const words = String(text).replace(/\r/g, "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = "";
      if (lines.length === maxLines) break;
    }
    line += `${line ? " " : ""}${word}`;
  }
  if (lines.length < maxLines && line) lines.push(line);
  const omitted = words.join(" ").length > lines.join(" ").length;
  if (omitted && lines.length) lines[lines.length - 1] = truncate(lines.at(-1), Math.max(1, width - 1)) + "…";
  return lines.join("\n") || " ";
}

function formatDuration(milliseconds) {
  if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
}

function toolDetail(name, result = {}) {
  if (result.error || result.message) return truncate(result.error || result.message, 120);
  if (name === "list_files") return `${result.entries?.length ?? 0} entries · ${result.path || "."}`;
  if (name === "read_file") return `${result.content?.length ?? 0} characters · ${result.path || "file"}`;
  if (name === "search_text") return `${result.matches?.length ?? 0} matches`;
  if (result.status) return `${result.status}${result.exit_code === undefined ? "" : ` · exit ${result.exit_code}`}${result.output ? ` · ${truncate(result.output.replace(/\s+/g, " "), 110)}` : ""}`;
  return "complete";
}

function activityColor(kind) {
  if (["error"].includes(kind)) return "#fb7185";
  if (["warning", "approval"].includes(kind)) return "#fbbf24";
  if (["success"].includes(kind)) return "#4bd4a8";
  if (["tool"].includes(kind)) return "#c4b5fd";
  return "#c6c7d1";
}

function clock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function truncate(value, limit) {
  const text = String(value);
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}
