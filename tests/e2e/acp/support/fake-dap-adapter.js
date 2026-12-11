#!/usr/bin/env node

const { writeFileSync } = require("node:fs")

const pidFile = process.env.KIMCHI_TEST_DAP_PID_FILE
if (!pidFile) throw new Error("KIMCHI_TEST_DAP_PID_FILE is required")
writeFileSync(pidFile, String(process.pid), "utf-8")

// Stay alive without writing a listening address or answering initialize.
setInterval(() => {}, 1_000)
