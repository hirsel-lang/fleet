"""Exercise the harbour's five MCP tools with two independently issued captain credentials."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "vm"))
from check import Chrome, start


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

    def request(self, method, params, notification=False, invalid_at=None, issue="ExpectedValue"):
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            body["id"] = 1
        req = Request(self.url, data=json.dumps(body).encode(), headers=self.headers)
        try:
            reply = urlopen(req, timeout=20)
        except HTTPError as error:
            if invalid_at is None or error.code != 400:
                raise
            with error:
                assert error.headers.get_content_type() == "application/json"
                payload = json.load(error)
            assert payload["id"] == body["id"]
            assert payload["error"] == {
                "code": -32602,
                "message": f"Invalid tool arguments at {invalid_at}: {issue}",
            }, payload
            return
        with reply as response:
            assert invalid_at is None, "expected HTTP 400 for invalid MCP tool arguments"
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
    assert initial["ship"] == steered["ship"]
    hull = lambda image: next(s for s in image["fleet"] if s["hull"]["id"] == image["ship"])
    assert hull(steered)["helm"]["turn"] == 1 and not hull(steered)["helm"]["anchored"]
    trimmed = north.tool("trim", {"sheet": 61})
    assert any(ship["hull"]["id"] == trimmed["ship"] and ship["helm"]["sheet"] == 61
               for ship in trimmed["fleet"])
    north.request("tools/call", {"name": "trim", "arguments": {"sheet": "87"}}, invalid_at="/sheet")
    after_refusal = north.tool("observe", {})
    assert after_refusal["accepted"] == trimmed["accepted"]
    assert any(ship["hull"]["id"] == trimmed["ship"] and ship["helm"]["sheet"] == 61
               for ship in after_refusal["fleet"])
    print("Wrong-type trim refused with -32602 at /sheet and no accepted command")
    south = Captain(url, second)
    south_image = south.tool("observe", {})
    assert south_image["ship"] != initial["ship"]
    for caller, other in ((north, south_image), (south, initial)):
        previous = caller.tool("observe", {})
        caller.request("tools/call", {"name": "helm", "arguments": {
            "ship": other["ship"], "turn": 1, "anchored": False, "sheet": -1,
        }}, invalid_at="/ship", issue="UnknownMember")
        observed = caller.tool("observe", {})
        assert observed["accepted"] == previous["accepted"]
    print("Each MCP principal's explicit command for the other ship was refused")
    following = north.tool("follow", {"leader": south_image["ship"], "formation": "Line"})
    assert hull(following)["following"]["leader"] == south_image["ship"]
    north.tool("moor", {"ring": 0}, refused=True)
    print("Five MCP tools exercised by two verified captains; distant berth refused")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("north", type=Path)
    parser.add_argument("south", type=Path)
    chrome = Path.home() / ".local/share/hirsel-browser/current"
    parser.add_argument("--chrome", default=str(chrome / "chrome"))
    parser.add_argument("--chromedriver", default=str(chrome / "chromedriver"))
    parser.add_argument("--chrome-arg", action="append", default=[])
    args = parser.parse_args()
    origin = urlsplit(args.url)._replace(path="", query="", fragment="").geturl()
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as stack:
        path = Path(scratch)
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
        for credential, name in ((args.north, "North"), (args.south, "South")):
            browser = Chrome(driver, args, path, path / name, netlog=False)
            stack.callback(browser.quit)
            browser.go(origin + "/licenses")
            browser.guest("""const {HarbourSession} = await import('/net/session.js');
                window.session = await HarbourSession.open({name: args[0], credential: async () => args[1]});
            """, name, credential.read_text().strip())
        check(args.url, args.north, args.south)
