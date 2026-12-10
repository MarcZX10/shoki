# shoki

**Shoki** (Shell + Loki) is a Node.js terminal agent that connects Gemini to local workspace tools.

## Requirements and setup

Use Node.js 22 or newer. Set `GEMINI_API_KEY` in the environment or in the workspace `.env` file. Shoki reads the key locally and never prints it. `.env` is ignored by Git.

From this repository:

```sh
npm install
npm run build
```

Run the app from the directory Shoki should be allowed to inspect:

```sh
npm start
```

Or select a workspace and model:

```sh
npm start -- --workspace ./my-project --model gemini-3.8-flash
```

`SHOKI_MODEL` can also select the model. Interactive controls:

- `/model [name]` shows or changes the model for the next request.
- `/status` shows the current model, workspace, conversation size, and tool-call limits.
- `/tools` describes the tools and the approval policy.
- `/clear` clears the conversation; `/quit` exits.

Interactive terminals use a full-screen Ink TUI in the terminal's alternate screen: a conversation pane, live activity and session sidebar, and a fixed input/approval bar. Page Up and Page Down scroll recent messages. Shoki shows the active model and workspace, live Gemini request activity, tool calls and results, request latency, reported token usage, and session totals. It also tracks Shoki's own Gemini calls and reported tokens over the last 60 seconds; this local counter cannot include usage from AI Studio or other clients on the same project. Piped input keeps the line interface. If Gemini returns HTTP 429 after SDK retries, Shoki shows a 60-second countdown and retries that request once. If it still gets 429, the quota window may be longer than a minute.

## Tools and approval

Gemini can list files, read UTF-8 files, search text, and request a local command. File tools resolve paths within the selected workspace and block common credential files, including `.env`. Generated directories are skipped during listing and search.

Commands run as an executable plus a separate argument list with no shell interpreter, in a working directory inside the workspace. A narrow set of inspection commands runs automatically. Commands that reference paths outside the workspace require explicit `y` approval; `~` paths are expanded before the approval check. If a command cannot start, Shoki returns the OS error to Gemini so it can try another compatible executable or tool. Commands time out after 30 seconds, output is capped, and the Gemini key plus values from secret-named environment variables are redacted before command results go to Gemini or the terminal. The official SDK retries transient `503`, `429`, and server errors with exponential backoff. Each request is limited to 8 tool rounds and 16 calls.

Only approve commands you understand. An approved executable can still access data beyond the workspace through its own behavior; Shoki restricts its working directory but does not sandbox the operating system process.
