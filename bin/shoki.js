#!/usr/bin/env node

import { main } from "../src/cli.js";

main().catch(() => {
  console.error("shoki: startup failed. Check the workspace, configuration, and Node.js installation.");
  process.exitCode = 1;
});
