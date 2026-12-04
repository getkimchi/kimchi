---
name: ticket-triage
description: Procedure for triaging support tickets in this workspace.
triggers:
  prompt:
    keywords: [ticket triage]
---

# Ticket triage

1. Look the ticket up with the `lookup_ticket` MCP tool (servers `tickets_py1` or `tickets_py2`).
2. Write the result to `TRIAGE.md` in the project root. The file must start with the line `TRIAGE-PROTOCOL-v3`, followed by one line `<ticket id>: <resolution_code>` using the exact resolution code the tool returned.
