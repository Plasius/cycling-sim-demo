"""Local server for the cycling sim. Tells the browser not to cache, so code edits always load.

Also keeps two small records next to the app:
  trainer-log.jsonl  diagnostics the app sends, for troubleshooting (POST /log)
  usage.json         Google Street View panoramas loaded per calendar month (GET /usage, POST /usage),
                     so the app can stop before Google's free monthly allowance is used up. Kept on disk
                     here rather than in the browser so clearing browser data cannot reset it.
"""
import datetime
import functools
import http.server
import json
import os
import threading

ROOT = os.path.dirname(os.path.abspath(__file__))
USAGE = os.path.join(ROOT, "usage.json")
usage_lock = threading.Lock()


def this_month():
    return datetime.date.today().strftime("%Y-%m")


def read_usage():
    try:
        with open(USAGE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


class Handler(http.server.SimpleHTTPRequestHandler):
    def send_json(self, data):
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/usage":
            month = this_month()
            return self.send_json({"month": month, "streetView": read_usage().get(month, 0)})
        return super().do_GET()

    def do_POST(self):
        length = min(int(self.headers.get("Content-Length", 0)), 20000)
        body = self.rfile.read(length)
        if self.path == "/usage":
            # Adds to this month's Street View count and returns the new total.
            try:
                n = max(0, min(100, int(json.loads(body or b"{}").get("streetView", 0))))
            except (ValueError, AttributeError):
                n = 0
            with usage_lock:
                usage, month = read_usage(), this_month()
                usage[month] = usage.get(month, 0) + n
                with open(USAGE, "w") as f:
                    json.dump(usage, f)
            return self.send_json({"month": month, "streetView": usage[month]})
        if self.path == "/log":
            path = os.path.join(ROOT, "trainer-log.jsonl")
            if not os.path.exists(path) or os.path.getsize(path) < 3_000_000:
                with open(path, "ab") as f:
                    f.write(body.replace(b"\n", b" ") + b"\n")
        self.send_response(204)
        self.end_headers()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 8123), functools.partial(Handler, directory=ROOT))
    print("Serving on http://localhost:8123")
    server.serve_forever()
