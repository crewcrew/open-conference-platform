"""Runs Firo's rules inside the web process.

The same engine.js that draws the pages also decides what is allowed, so the
two can never disagree. JavaScript runs in V8 through mini-racer, with no
access to files, the network or Python.
"""

import atexit
import json
import os
import secrets
import threading
from pathlib import Path

from py_mini_racer import MiniRacer

HERE = Path(__file__).resolve().parent
SOURCES = [HERE / "js/shim.js", HERE / "static/firo/engine.js", HERE / "js/server.js"]
TIME_LIMIT = 20  # seconds


class EngineError(Exception):
    """The rules broke. Details are for the log, never for the page."""


class Engine:
    def __init__(self):
        self.lock = threading.RLock()
        self._js = None
        self._pid = None
        self._has_sample = False

    def _start(self):
        # One runtime per process. Gunicorn forks its workers, and V8 does not survive a fork.
        if self._js is None or self._pid != os.getpid():
            self._js, self._pid, self._has_sample = MiniRacer(), os.getpid(), False
            for path in SOURCES:
                self._js.eval(path.read_text(encoding="utf-8"))
        return self._js

    def close(self):
        with self.lock:
            if self._js is not None and self._pid == os.getpid():
                self._js.close()
            self._js = None

    def call(self, name, *args):
        with self.lock:
            js = self._start()
            try:
                js.eval(f'firoSeed("{secrets.token_hex(32)}")')
                return js.eval(f"{name}({', '.join(json.dumps(a) for a in args)})", timeout_sec=TIME_LIMIT)
            except Exception as error:
                self.close()  # start again from the database rather than trust a broken runtime
                raise EngineError(str(error)[:600]) from error

    def sample(self, now):
        with self.lock:
            if not self._has_sample:
                self._start().eval((HERE / "static/firo/seed.js").read_text(encoding="utf-8"))
                self._has_sample = True
            return json.loads(self.call("srv.sample", now))


engine = Engine()
atexit.register(engine.close)
