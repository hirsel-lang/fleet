"""Exercise the harbour's five MCP tools with two independently issued captain credentials."""
import argparse
import json
from pathlib import Path
from urllib.request import Request, urlopen


class Captain:
    def __init__(self, url, credential):
        self.url = url
        self.headers = {
            "Authorization": "Bearer " + credential.read_text().strip(),
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        reply = self.request("initialize", {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "Fleet authority trial", "version": "1"},
        })
        self.headers["mcp-protocol-version"] = reply["protocolVersion"]
        self.request("notifications/initialized", {}, notification=True)

    def request(self, method, params, notification=False):
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            body["id"] = 1
        req = Request(self.url, data=json.dumps(body).encode(), headers=self.headers)
        with urlopen(req, timeout=20) as response:
            if session := response.headers.get("mcp-session-id"):
                self.headers["mcp-session-id"] = session
            payload = response.read()
            if notification:
                assert response.status == 202 and not payload
                return
            if response.headers.get_content_type() == "text/event-stream":
                payload = next(line[6:] for line in payload.splitlines() if line.startswith(b"data: "))
            return json.loads(payload)["result"]

    def tool(self, name, arguments, refused=False):
        result = self.request("tools/call", {"name": name, "arguments": arguments})
        if refused:
            assert result.get("isError"), name
            return
        assert not result.get("isError"), name
        return json.loads(result["content"][0]["text"])


def check(url, first, second):
    north = Captain(url, first)
    listed = north.request("tools/list", {})
    assert {row["name"] for row in listed["tools"]} == {"observe", "helm", "trim", "follow", "moor"}
    initial = north.tool("observe", {})
    steered = north.tool("helm", {"turn": 1, "anchored": False, "sheet": -1})
    assert initial["ship"] == steered["ship"] and int(steered["accepted"]) > int(initial["accepted"])
    trimmed = north.tool("trim", {"sheet": 61})
    assert any(ship["hull"]["id"] == trimmed["ship"] and ship["helm"]["sheet"] == 61
               for ship in trimmed["fleet"])
    south = Captain(url, second).tool("observe", {})
    assert south["ship"] != initial["ship"]
    following = north.tool("follow", {"leader": south["ship"], "formation": "Line"})
    assert int(following["accepted"]) > int(trimmed["accepted"])
    north.tool("moor", {"ring": 0}, refused=True)
    print("Five MCP tools exercised by two verified captains; distant berth refused")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("north", type=Path)
    parser.add_argument("south", type=Path)
    args = parser.parse_args()
    check(args.url, args.north, args.south)
