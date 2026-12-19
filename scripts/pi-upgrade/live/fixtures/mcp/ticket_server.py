"""Ticket-lookup MCP server used by the Pi upgrade live checks.

Runs unchanged on the Python MCP SDK 1.x (``FastMCP``) and 2.x (``MCPServer``),
so the same tool contract is exercised against both SDK generations.

The answer to ``lookup_ticket`` is an HMAC of the ticket id keyed with
``TICKET_SERVER_SECRET``: a model cannot produce it without really calling
the tool, which is what the scenario checkers rely on.

Usage: python ticket_server.py [stdio|streamable-http] [port]
"""

import hashlib
import hmac
import os
import sys
from importlib.metadata import version

SDK_VERSION = version("mcp")
SECRET = os.environ.get("TICKET_SERVER_SECRET", "kimchi-upgrade-probe").encode()

try:  # SDK 2.x
    from mcp.server import MCPServer as Server
except ImportError:  # SDK 1.x
    from mcp.server.fastmcp import FastMCP as Server

transport = sys.argv[1] if len(sys.argv) > 1 else "stdio"
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8000

kwargs = {}
if SDK_VERSION.startswith("1.") and transport != "stdio":
    kwargs = {"host": "127.0.0.1", "port": port}
server = Server("kimchi-ticket-server", **kwargs)


def ticket_code(ticket_id: str) -> str:
    digest = hmac.new(SECRET, ticket_id.strip().upper().encode(), hashlib.sha256).hexdigest()
    return f"TCK-{digest[:10].upper()}"


@server.tool()
def lookup_ticket(ticket_id: str) -> str:
    """Look up an internal ticket by id (for example KIM-42) and return its resolution code."""
    return f"Ticket {ticket_id.strip().upper()}: status=resolved resolution_code={ticket_code(ticket_id)}"


@server.tool()
def server_info() -> str:
    """Report which MCP SDK this server runs on."""
    return f"kimchi-ticket-server python-mcp-sdk={SDK_VERSION} transport={transport}"


if __name__ == "__main__":
    if transport == "stdio":
        server.run()
    elif SDK_VERSION.startswith("1."):
        server.run(transport="streamable-http")
    else:
        server.run(transport="streamable-http", host="127.0.0.1", port=port)
