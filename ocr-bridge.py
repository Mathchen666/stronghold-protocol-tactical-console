#!/usr/bin/env python3
"""卫戍协议 · 战术台 — 屏幕 OCR 桥。

只做三件事：
1. 在游戏处于前台时截取游戏窗口；
2. 把商品栏交给 Windows 自带 OCR（通过一个常驻 PowerShell OCR 引擎）；
3. 把识别到的干员名通过本地 HTTP API 提供给战术台网页。

不读内存、不注入、不修改游戏。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image, ImageGrab

ROOT = Path(__file__).resolve().parent
CONFIG_PATH = ROOT / "ocr-config.json"
REQUEST_PATH = ROOT / "ocr-request.json"
RESULT_PATH = ROOT / "ocr-result.json"
STOP_PATH = ROOT / "ocr-stop"
LIVE_PATH = ROOT / "ocr-live.json"
SCREENSHOT_PATH = ROOT / "ocr-last.jpg"
CROP_PATH = ROOT / "ocr-crop.png"
ENGINE_LOG = ROOT / "ocr-engine.log"

CREATE_NO_WINDOW = 0x08000000
user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass


def load_operators():
    src = (ROOT / "data.js").read_text(encoding="utf-8")
    start = src.index("const DATA = ") + len("const DATA = ")
    end = src.index(";", start)
    # DATA contains semicolons inside strings; use the known tail marker instead
    marker = "\nif (typeof module"
    end = src.index(marker, start)
    data = json.loads(src[start:end].rstrip().rstrip(";"))
    ops = []
    for op in data["operators"]:
        norm = normalize(op["name"])
        if norm:
            ops.append({"name": op["name"], "norm": norm, "len": len(norm)})
    ops.sort(key=lambda x: -x["len"])
    return ops


def normalize(s):
    s = re.sub(r"\s+", "", s or "")
    s = re.sub(r"[^0-9A-Za-z\u4e00-\u9fa5·.“”]", "", s)
    s = re.sub(r"[0-9]", "", s)
    return s.lower()


def levenshtein(a, b):
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[-1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def similarity(a, b):
    return 1.0 - levenshtein(a, b) / max(len(a), len(b), 1)


def match_cards(lines, crop_w, crop_h, operators, min_score):
    cards = []
    for ln in lines:
        text = ln.get("text", "")
        norm = normalize(text)
        if not norm:
            continue
        x = int(ln.get("x", 0))
        y = int(ln.get("y", 0))
        if y < crop_h * 0.45:
            continue
        if x < crop_w * 0.04:
            continue
        best = None
        for op in operators:
            n = op["norm"]
            score = 0.0
            if norm == n:
                score = 1.0
            elif len(n) >= 2 and n in norm:
                score = 0.955 + min(0.03, len(n) * 0.004)
            elif len(n) >= 2 and len(norm) >= 2 and norm in n:
                score = 0.78
            elif len(n) >= 2 and abs(len(norm) - len(n)) <= 2:
                sim = similarity(norm, n)
                if sim >= 0.70:
                    score = sim
            if score and (best is None or score > best[1] or (score == best[1] and len(n) > best[2])):
                best = (op["name"], score, len(n))
        if best and best[1] >= min_score:
            cards.append({"name": best[0], "score": round(best[1], 3), "x": x, "y": y, "ocr": text})
    cards.sort(key=lambda c: c["x"])
    out = []
    for c in cards:
        if not any(abs(o["x"] - c["x"]) < 24 and o["name"] == c["name"] for o in out):
            out.append(c)
    return out


def find_game_window():
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    found = []

    def cb(hwnd, lparam):
        try:
            if not user32.IsWindowVisible(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if n <= 0:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            title = buf.value
            if title.strip() == "明日方舟" or title.strip() == "Arknights":
                rect = wt.RECT()
                if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                    w = rect.right - rect.left
                    h = rect.bottom - rect.top
                    minimized = bool(user32.IsIconic(hwnd))
                    if minimized or (w >= 400 and h >= 300):
                        found.append({"hwnd": hwnd, "title": title, "left": rect.left, "top": rect.top, "right": rect.right, "bottom": rect.bottom, "w": w, "h": h, "minimized": minimized})
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if not found:
        return None
    return max(found, key=lambda x: x["w"] * x["h"])


class Bridge:
    def __init__(self, port=8765, test_image=None):
        self.port = port
        self.test_image = Path(test_image).resolve() if test_image else None
        self.operators = load_operators()
        self.config = self.load_config()
        self.lock = threading.Lock()
        self.ocr_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.engine = None
        self.req_id = 0
        self.published_cards = []
        self.published_key = ""
        self.candidate_key = ""
        self.stable_count = 0
        self.seq = 0
        self.last_snapshot = None
        self.last_scan = None
        self.last_error = None
        self.last_lines = []
        self.last_game = None
        self.paused = True
        self.mode = "test" if self.test_image else "live"

    def load_config(self):
        cfg = {
            "region": {"left": 0.18, "top": 0.70, "width": 0.84, "height": 0.30},
            "intervalMs": 1200,
            "minScore": 0.72,
            "stabilize": 2,
            "minCards": 3,
        }
        if CONFIG_PATH.exists():
            try:
                loaded = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
                if isinstance(loaded.get("region"), dict):
                    for k in ("left", "top", "width", "height"):
                        if k in loaded["region"]:
                            cfg["region"][k] = float(loaded["region"][k])
                for k in ("intervalMs", "minScore", "stabilize", "minCards"):
                    if k in loaded:
                        cfg[k] = loaded[k]
            except Exception:
                pass
        return cfg

    def save_config(self):
        try:
            CONFIG_PATH.write_text(json.dumps(self.config, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass

    def start_engine(self):
        for p in (STOP_PATH,):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
        flags = CREATE_NO_WINDOW if os.name == "nt" else 0
        self.engine = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "ocr-engine.ps1")],
            cwd=str(ROOT), creationflags=flags,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )

    def stop_engine(self):
        try:
            STOP_PATH.write_text("stop", encoding="utf-8")
        except Exception:
            pass
        if self.engine:
            try:
                self.engine.wait(timeout=2)
            except Exception:
                try:
                    self.engine.terminate()
                except Exception:
                    pass

    def ocr(self, image_path):
        with self.ocr_lock:
            self.req_id += 1
            rid = self.req_id
            # OCR engine may keep the source file open briefly; use a unique copy
            unique = ROOT / f"ocr-request-{rid}.png"
            try:
                shutil.copyfile(image_path, unique)
            except Exception:
                unique = Path(image_path)
            payload = {"id": rid, "path": str(unique)}
            tmp = REQUEST_PATH.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            tmp.replace(REQUEST_PATH)
            deadline = time.time() + 5
            try:
                while time.time() < deadline:
                    if RESULT_PATH.exists():
                        try:
                            res = json.loads(RESULT_PATH.read_text(encoding="utf-8"))
                            if int(res.get("id", -1)) == rid:
                                return res.get("lines", []) if res.get("ok") else []
                        except Exception:
                            pass
                    time.sleep(0.03)
                return []
            finally:
                try:
                    unique.unlink()
                except Exception:
                    pass

    def capture(self, game):
        vx = user32.GetSystemMetrics(76)
        vy = user32.GetSystemMetrics(77)
        vw = user32.GetSystemMetrics(78)
        vh = user32.GetSystemMetrics(79)
        left = max(game["left"], vx)
        top = max(game["top"], vy)
        right = min(game["right"], vx + vw)
        bottom = min(game["bottom"], vy + vh)
        im = ImageGrab.grab(bbox=(left, top, right, bottom), all_screens=True).convert("RGB")
        im.save(SCREENSHOT_PATH, "JPEG", quality=72)
        r = self.config["region"]
        w, h = im.size
        cx = max(0, min(int(w * float(r["left"])), w - 10))
        cy = max(0, min(int(h * float(r["top"])), h - 10))
        cw = max(10, min(int(w * float(r["width"])), w - cx))
        ch = max(10, min(int(h * float(r["height"])), h - cy))
        crop = im.crop((cx, cy, cx + cw, cy + ch))
        scaled = crop.resize((crop.width * 2, crop.height * 2), Image.LANCZOS)
        scaled.save(CROP_PATH, "PNG")
        return {"width": scaled.width, "height": scaled.height}

    def process_image(self, image_path):
        im = Image.open(image_path).convert("RGB")
        r = self.config["region"]
        w, h = im.size
        cx = max(0, min(int(w * float(r["left"])), w - 10))
        cy = max(0, min(int(h * float(r["top"])), h - 10))
        cw = max(10, min(int(w * float(r["width"])), w - cx))
        ch = max(10, min(int(h * float(r["height"])), h - cy))
        crop = im.crop((cx, cy, cx + cw, cy + ch))
        scaled = crop.resize((crop.width * 2, crop.height * 2), Image.LANCZOS)
        scaled.save(CROP_PATH, "PNG")
        im.save(SCREENSHOT_PATH, "JPEG", quality=72)
        lines = self.ocr(CROP_PATH)
        return lines, scaled.width, scaled.height

    def update_cards(self, cards):
        min_cards = int(self.config.get("minCards", 3))
        stabilize = int(self.config.get("stabilize", 2))
        key = "|".join(c["name"] for c in cards)
        if len(cards) < min_cards:
            self.candidate_key = ""
            self.stable_count = 0
            return False
        if key == self.candidate_key:
            self.stable_count += 1
        else:
            self.candidate_key = key
            self.stable_count = 1
        if self.stable_count >= stabilize and key != self.published_key:
            self.published_cards = cards
            self.published_key = key
            self.seq += 1
            return True
        return False

    def scan_once(self):
        if self.test_image:
            lines, cw, ch = self.process_image(self.test_image)
            self.last_lines = lines
            cards = match_cards(lines, cw, ch, self.operators, float(self.config["minScore"]))
            changed = self.update_cards(cards)
            self.last_scan = time.strftime("%Y-%m-%dT%H:%M:%S")
            self.paused = False
            self.last_error = None
            self.last_game = {"title": "TEST", "width": 0, "height": 0, "foreground": True}
            self.last_snapshot = self.snapshot()
            return self.last_snapshot

        game = find_game_window()
        if not game:
            self.paused = True
            self.last_error = "Arknights window not found"
            self.last_game = None
            self.last_snapshot = self.snapshot()
            return self.last_snapshot
        fg = user32.GetForegroundWindow()
        game["foreground"] = (fg == game["hwnd"])
        self.last_game = game
        if not game["foreground"]:
            self.paused = True
            self.last_error = "Game is minimized or not in the foreground (auto scan paused)"
            self.last_snapshot = self.snapshot()
            return self.last_snapshot
        try:
            caps = self.capture(game)
            lines = self.ocr(CROP_PATH)
            self.last_lines = lines
            cards = match_cards(lines, caps["width"], caps["height"], self.operators, float(self.config["minScore"]))
            changed = self.update_cards(cards)
            self.paused = False
            self.last_error = None
            self.last_scan = time.strftime("%Y-%m-%dT%H:%M:%S")
            if changed:
                try:
                    (ROOT / "ocr-bridge.log").open("a", encoding="utf-8").write(
                        time.strftime("%Y-%m-%dT%H:%M:%S") + " cards=" + json.dumps([c["name"] for c in self.published_cards], ensure_ascii=False) + "\n"
                    )
                except Exception:
                    pass
        except Exception as e:
            self.last_error = str(e)
            self.paused = False
            traceback.print_exc()
        self.last_snapshot = self.snapshot()
        return self.last_snapshot

    def snapshot(self):
        cards = self.published_cards
        return {
            "ok": self.last_error is None and (self.paused is False or bool(cards)),
            "server": "ocr",
            "mode": self.mode,
            "paused": self.paused,
            "stable": (not self.paused) and self.stable_count >= int(self.config.get("stabilize", 2)),
            "cards": cards,
            "seq": self.seq,
            "lastScan": self.last_scan,
            "region": self.config["region"],
            "minScore": self.config["minScore"],
            "minCards": self.config["minCards"],
            "game": self.last_game,
            "error": self.last_error,
            "raw": self.last_lines[:20],
        }

    def loop(self):
        interval = max(0.6, int(self.config.get("intervalMs", 1200)) / 1000.0)
        while not self.stop_event.is_set():
            try:
                self.scan_once()
            except Exception:
                traceback.print_exc()
            interval = max(0.6, int(self.config.get("intervalMs", 1200)) / 1000.0)
            self.stop_event.wait(interval)

    def status(self):
        snap = self.last_snapshot if self.last_snapshot is not None else self.snapshot()
        snap = dict(snap)
        snap["seq"] = self.seq
        snap["cards"] = self.published_cards
        snap["region"] = self.config["region"]
        return snap


class Handler(SimpleHTTPRequestHandler):
    bridge = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/status":
            self.send_json(self.bridge.status())
            return
        if path == "/api/scan":
            self.send_json(self.bridge.scan_once())
            return
        if path == "/api/config":
            self.send_json({"ok": True, **self.bridge.config})
            return
        if path == "/api/screenshot":
            return self.send_file(SCREENSHOT_PATH, "image/jpeg")
        if path == "/api/crop":
            return self.send_file(CROP_PATH, "image/png")
        if path == "/api/quit":
            self.send_json({"ok": True, "message": "stopping"})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/region":
            try:
                n = int(self.headers.get("Content-Length", 0))
                obj = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
                r = self.bridge.config["region"]
                for k in ("left", "top", "width", "height"):
                    if k in obj:
                        r[k] = round(float(obj[k]), 4)
                r["left"] = min(0.95, max(0.0, r["left"]))
                r["top"] = min(0.95, max(0.0, r["top"]))
                r["width"] = min(1.0 - r["left"], max(0.05, r["width"]))
                r["height"] = min(1.0 - r["top"], max(0.05, r["height"]))
                self.bridge.config["region"] = r
                self.bridge.save_config()
                self.send_json({"ok": True, "region": r})
            except Exception as e:
                self.send_json({"ok": False, "error": str(e)}, 400)
            return
        self.send_json({"ok": False, "error": "not found"}, 404)

    def send_file(self, path, content_type):
        try:
            data = Path(path).read_bytes()
        except Exception:
            self.send_json({"ok": False, "error": "no file"}, 404)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--test-image", default="")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    bridge = Bridge(port=args.port, test_image=args.test_image or None)
    Handler.bridge = bridge
    bridge.start_engine()
    if not args.test_image:
        threading.Thread(target=bridge.loop, daemon=True).start()
    else:
        bridge.scan_once()
        bridge.scan_once()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"OCR bridge: http://127.0.0.1:{args.port}/", flush=True)
    if not args.no_browser:
        try:
            os.startfile(f"http://127.0.0.1:{args.port}/")
        except Exception:
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        bridge.stop_event.set()
        bridge.stop_engine()
        try:
            server.server_close()
        except Exception:
            pass
        try:
            sys.stdout.flush()
        except Exception:
            pass
        os._exit(0)


if __name__ == "__main__":
    main()
