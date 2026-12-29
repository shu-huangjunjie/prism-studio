//! Built-in zero-dependency persistent Python Notebook kernel engine for PrismStudio.
//!
//! Spawns a lightweight hidden Python process from any user-selected Python environment
//! (PyTorch/GPU, Conda, `.venv`, or system Python — no `ipykernel` or `jupyter` install required),
//! preserves state across cell runs, streams stdout/stderr in real time, captures rich MIME
//! outputs (`image/png` from Matplotlib, `text/html` from Pandas DataFrames, SVG, LaTeX, Markdown),
//! supports common Jupyter magics (`!cmd`, `%time`, `%%time`, `%cd`, `%pwd`, `%who`, `%whos`,
//! `%matplotlib inline`, `%%writefile`), allows non-destructive `KeyboardInterrupt` interruption,
//! and exposes structured live variable inspection.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, WebviewWindow};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const PROTOCOL_PREFIX: &str = "__PRISM_NB__:";

const NOTEBOOK_KERNEL_PY: &str = r#"
import ast
import base64
import ctypes
import io
import json
import os
import queue
import shlex
import subprocess
import sys
import threading
import time
import traceback
import types
import _thread

_PROTO = "__PRISM_NB__:"
_REAL_OUT = sys.stdout
_SEND_LOCK = threading.Lock()
_CMD_QUEUE = queue.Queue()
_CURRENT_EXEC = {"exec_id": None, "cell_id": None}
_EXEC_COUNT = 0
_USER_NS = {}
_MAIN_TID = threading.get_ident()
_RUNNING_PROC_LOCK = threading.Lock()
_RUNNING_SUBPROC = None


def _send(payload):
    line = _PROTO + json.dumps(payload, ensure_ascii=False) + "\n"
    with _SEND_LOCK:
        try:
            _REAL_OUT.write(line)
            _REAL_OUT.flush()
        except Exception:
            pass


class _StreamRedirector(io.TextIOBase):
    def __init__(self, stream_name):
        self._stream_name = stream_name
        self._buf = []
        self._lock = threading.Lock()
        self._last_flush = time.monotonic()

    @property
    def encoding(self):
        return "utf-8"

    def isatty(self):
        return False

    def writable(self):
        return True

    def write(self, s):
        if not s:
            return 0
        if not isinstance(s, str):
            s = str(s)
        with self._lock:
            self._buf.append(s)
            now = time.monotonic()
            should_flush = ("\n" in s) or ("\r" in s) or (now - self._last_flush >= 0.04) or (len(self._buf) >= 32)
        if should_flush:
            self.flush()
        return len(s)

    def flush(self):
        with self._lock:
            if not self._buf:
                return
            text = "".join(self._buf)
            self._buf.clear()
            self._last_flush = time.monotonic()
        exec_id = _CURRENT_EXEC["exec_id"]
        cell_id = _CURRENT_EXEC["cell_id"]
        if exec_id:
            _send({
                "type": "output",
                "execId": exec_id,
                "cellId": cell_id,
                "output": {
                    "output_type": "stream",
                    "name": self._stream_name,
                    "text": text,
                },
            })


def _to_b64_str(val):
    if isinstance(val, (bytes, bytearray)):
        return base64.b64encode(bytes(val)).decode("ascii")
    if isinstance(val, str):
        return val
    return None


def _format_rich_bundle(obj):
    data = {}
    if obj is None:
        return data
    # Avoid calling repr hooks on classes/types themselves
    is_type = isinstance(obj, type)
    if not is_type:
        for attr, mime, is_bin in (
            ("_repr_png_", "image/png", True),
            ("_repr_jpeg_", "image/jpeg", True),
            ("_repr_svg_", "image/svg+xml", False),
            ("_repr_html_", "text/html", False),
            ("_repr_latex_", "text/latex", False),
            ("_repr_markdown_", "text/markdown", False),
            ("_repr_json_", "application/json", False),
        ):
            fn = getattr(obj, attr, None)
            if callable(fn):
                try:
                    val = fn()
                    if isinstance(val, tuple) and len(val) >= 1:
                        val = val[0]
                    if val is None:
                        continue
                    if is_bin:
                        b64 = _to_b64_str(val)
                        if b64:
                            data[mime] = b64
                    elif mime == "application/json":
                        data[mime] = val
                    elif isinstance(val, str) and val != "":
                        data[mime] = val
                except Exception:
                    pass
    try:
        data["text/plain"] = repr(obj)
    except Exception as exc:
        data["text/plain"] = f"<unprintable {type(obj).__name__}: {exc}>"
    return data


def _emit_display(obj, result_mode=False, exec_count=None):
    exec_id = _CURRENT_EXEC["exec_id"]
    cell_id = _CURRENT_EXEC["cell_id"]
    if not exec_id:
        return
    bundle = _format_rich_bundle(obj)
    if not bundle:
        return
    if result_mode:
        out = {
            "output_type": "execute_result",
            "execution_count": exec_count,
            "data": bundle,
            "metadata": {},
        }
    else:
        out = {
            "output_type": "display_data",
            "data": bundle,
            "metadata": {},
        }
    _send({
        "type": "output",
        "execId": exec_id,
        "cellId": cell_id,
        "output": out,
    })


def _prism_display(*objs):
    sys.stdout.flush()
    sys.stderr.flush()
    for obj in objs:
        _emit_display(obj, result_mode=False)


def _prism_clear_output(wait=False):
    exec_id = _CURRENT_EXEC["exec_id"]
    cell_id = _CURRENT_EXEC["cell_id"]
    if exec_id:
        _send({
            "type": "clear_output",
            "execId": exec_id,
            "cellId": cell_id,
            "wait": bool(wait),
        })


class _PrismHTML:
    def __init__(self, data=""):
        self.data = str(data)
    def _repr_html_(self):
        return self.data
    def __repr__(self):
        return "<IPython.core.display.HTML object>"


class _PrismMarkdown:
    def __init__(self, data=""):
        self.data = str(data)
    def _repr_markdown_(self):
        return self.data
    def __repr__(self):
        return self.data


class _PrismLatex:
    def __init__(self, data=""):
        self.data = str(data)
    def _repr_latex_(self):
        return self.data
    def __repr__(self):
        return self.data


class _PrismSVG:
    def __init__(self, data="", filename=None):
        if filename and os.path.isfile(filename):
            with open(filename, "r", encoding="utf-8", errors="replace") as f:
                self.data = f.read()
        else:
            self.data = str(data)
    def _repr_svg_(self):
        return self.data
    def __repr__(self):
        return "<IPython.core.display.SVG object>"


class _PrismImage:
    def __init__(self, data=None, filename=None, format="png"):
        self.format = (format or "png").lower()
        self.raw = None
        if filename and os.path.isfile(filename):
            ext = os.path.splitext(filename)[1].lower().lstrip(".")
            if ext in ("jpg", "jpeg"):
                self.format = "jpeg"
            elif ext == "png":
                self.format = "png"
            with open(filename, "rb") as f:
                self.raw = f.read()
        elif isinstance(data, (bytes, bytearray)):
            self.raw = bytes(data)
        elif isinstance(data, str) and os.path.isfile(data):
            with open(data, "rb") as f:
                self.raw = f.read()
    def _repr_png_(self):
        if self.raw and self.format == "png":
            return self.raw
        return None
    def _repr_jpeg_(self):
        if self.raw and self.format in ("jpg", "jpeg"):
            return self.raw
        return None
    def __repr__(self):
        return f"<IPython.core.display.Image ({self.format})>"


class _PrismJSON:
    def __init__(self, data=None):
        self.data = data
    def _repr_json_(self):
        return self.data
    def __repr__(self):
        return json.dumps(self.data, ensure_ascii=False, indent=2)


def _install_ipython_shim_if_missing():
    if "IPython" in sys.modules:
        return
    try:
        import importlib.util
        if importlib.util.find_spec("IPython") is not None:
            return
    except Exception:
        pass
    ip_mod = types.ModuleType("IPython")
    ip_mod.__path__ = []
    ip_mod.get_ipython = lambda: None
    ip_mod.version_info = (8, 0, 0, "")
    disp_mod = types.ModuleType("IPython.display")
    disp_mod.display = _prism_display
    disp_mod.clear_output = _prism_clear_output
    disp_mod.HTML = _PrismHTML
    disp_mod.Markdown = _PrismMarkdown
    disp_mod.Latex = _PrismLatex
    disp_mod.Math = _PrismLatex
    disp_mod.SVG = _PrismSVG
    disp_mod.Image = _PrismImage
    disp_mod.JSON = _PrismJSON
    ip_mod.display = disp_mod
    sys.modules["IPython"] = ip_mod
    sys.modules["IPython.display"] = disp_mod


_MPL_PATCHED = False
_MPL_DPI = 140


def _flush_matplotlib_figures():
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        fignums = list(plt.get_fignums())
    except Exception:
        return
    for num in fignums:
        try:
            fig = plt.figure(num)
            buf = io.BytesIO()
            fig.savefig(buf, format="png", dpi=_MPL_DPI, bbox_inches="tight")
            png_bytes = buf.getvalue()
            buf.close()
            if png_bytes:
                b64 = base64.b64encode(png_bytes).decode("ascii")
                exec_id = _CURRENT_EXEC["exec_id"]
                cell_id = _CURRENT_EXEC["cell_id"]
                if exec_id:
                    _send({
                        "type": "output",
                        "execId": exec_id,
                        "cellId": cell_id,
                        "output": {
                            "output_type": "display_data",
                            "data": {
                                "image/png": b64,
                                "text/plain": f"<Figure size {fig.get_size_inches()[0]:.1f}x{fig.get_size_inches()[1]:.1f}>",
                            },
                            "metadata": {},
                        },
                    })
        except Exception:
            pass
        finally:
            try:
                plt.close(num)
            except Exception:
                pass


def _ensure_matplotlib_hook():
    global _MPL_PATCHED
    os.environ.setdefault("MPLBACKEND", "Agg")
    if _MPL_PATCHED:
        return
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is not None:
        def _prism_show(*args, **kwargs):
            sys.stdout.flush()
            _flush_matplotlib_figures()
        plt.show = _prism_show
        _MPL_PATCHED = True


def _run_shell_command(cmd_text, shell_kind="cmd"):
    global _RUNNING_SUBPROC
    sys.stdout.flush()
    sys.stderr.flush()
    if shell_kind == "powershell":
        args = ["powershell.exe", "-NoProfile", "-Command", cmd_text]
    else:
        args = cmd_text
    try:
        proc = subprocess.Popen(
            args,
            shell=(shell_kind != "powershell"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=os.getcwd(),
        )
    except Exception as exc:
        print(f"启动命令失败: {exc}", file=sys.stderr)
        return

    with _RUNNING_PROC_LOCK:
        _RUNNING_SUBPROC = proc

    def _pump(pipe, stream_obj):
        try:
            for chunk in iter(lambda: pipe.read(4096), b""):
                try:
                    text = chunk.decode("utf-8")
                except UnicodeDecodeError:
                    text = chunk.decode("gbk", errors="replace")
                stream_obj.write(text)
                stream_obj.flush()
        except Exception:
            pass

    t_out = threading.Thread(target=_pump, args=(proc.stdout, sys.stdout), daemon=True)
    t_err = threading.Thread(target=_pump, args=(proc.stderr, sys.stderr), daemon=True)
    t_out.start()
    t_err.start()
    try:
        proc.wait()
    finally:
        with _RUNNING_PROC_LOCK:
            _RUNNING_SUBPROC = None
        t_out.join(timeout=1.0)
        t_err.join(timeout=1.0)


def _describe_var(name, val):
    tname = type(val).__name__
    shape = ""
    if hasattr(val, "shape"):
        try:
            s = tuple(val.shape)
            dtype = getattr(val, "dtype", None)
            shape = f"{s} ({dtype})" if dtype is not None else str(s)
        except Exception:
            pass
    elif isinstance(val, (list, tuple, dict, set, str, bytes)):
        try:
            shape = f"len={len(val)}"
        except Exception:
            pass
    try:
        preview = repr(val)
        if len(preview) > 120:
            preview = preview[:117] + "..."
    except Exception:
        preview = f"<{tname}>"
    return {
        "name": name,
        "typeName": tname,
        "shape": shape,
        "preview": preview,
    }


def _collect_variables():
    out = []
    skip_names = {"__builtins__", "__name__", "__doc__", "__package__", "__loader__", "__spec__", "display", "clear_output", "_oh", "_ih", "_i", "_ii", "_iii", "_"}
    for name, val in list(_USER_NS.items()):
        if name.startswith("_") or name in skip_names:
            continue
        if isinstance(val, types.ModuleType):
            continue
        if callable(val) and not hasattr(val, "shape") and not isinstance(val, (dict, list)):
            # Include user-defined functions/classes lightly or focus on data objects; include functions too!
            out.append({
                "name": name,
                "typeName": type(val).__name__,
                "shape": "",
                "preview": getattr(val, "__qualname__", repr(val))[:100],
            })
            continue
        out.append(_describe_var(name, val))
    out.sort(key=lambda item: item["name"].lower())
    return out[:200]


def _print_whos():
    items = _collect_variables()
    if not items:
        print("Interactive namespace is empty.")
        return
    print(f"{'Variable':<20} {'Type':<18} {'Shape/Len':<20} {'Data/Info'}")
    print("-" * 80)
    for item in items:
        print(f"{item['name']:<20} {item['typeName']:<18} {item['shape']:<20} {item['preview']}")


def _reset_namespace():
    _USER_NS.clear()
    _init_namespace()


def _init_namespace():
    _USER_NS["__name__"] = "__main__"
    _USER_NS["__doc__"] = None
    _USER_NS["__package__"] = None
    _USER_NS["display"] = _prism_display
    _USER_NS["clear_output"] = _prism_clear_output
    _USER_NS["_oh"] = {}
    _USER_NS["_ih"] = []


def _exec_python_code(code_str, exec_count):
    _ensure_matplotlib_hook()
    stripped = code_str.strip()
    if not stripped:
        return
    suppress_last = stripped.endswith(";")
    filename = f"<cell-{exec_count}>"
    tree = ast.parse(code_str, filename=filename, mode="exec")
    _ensure_matplotlib_hook()
    if not tree.body:
        return
    last_node = tree.body[-1]
    if isinstance(last_node, ast.Expr) and not suppress_last:
        body_mod = ast.Module(body=tree.body[:-1], type_ignores=[])
        if body_mod.body:
            exec(compile(body_mod, filename, "exec"), _USER_NS)
        expr_mod = ast.Expression(body=last_node.value)
        result = eval(compile(expr_mod, filename, "eval"), _USER_NS)
        _ensure_matplotlib_hook()
        if result is not None:
            _USER_NS["_"] = result
            _USER_NS[f"_{exec_count}"] = result
            oh = _USER_NS.get("_oh")
            if isinstance(oh, dict):
                oh[exec_count] = result
            sys.stdout.flush()
            sys.stderr.flush()
            _emit_display(result, result_mode=True, exec_count=exec_count)
    else:
        exec(compile(tree, filename, "exec"), _USER_NS)
    _ensure_matplotlib_hook()


def _execute_cell(exec_id, cell_id, raw_code):
    global _EXEC_COUNT, _MPL_DPI
    _EXEC_COUNT += 1
    exec_count = _EXEC_COUNT
    _CURRENT_EXEC["exec_id"] = exec_id
    _CURRENT_EXEC["cell_id"] = cell_id
    t0 = time.perf_counter()
    c0 = time.process_time()
    status = "ok"

    ih = _USER_NS.get("_ih")
    if isinstance(ih, list):
        ih.append(raw_code)
    _USER_NS["_i"] = raw_code

    _send({
        "type": "started",
        "execId": exec_id,
        "cellId": cell_id,
        "executionCount": exec_count,
    })

    try:
        lines = raw_code.replace("\r\n", "\n").split("\n")
        first_line = lines[0].strip() if lines else ""

        # Cell magics (%%...)
        if first_line.startswith("%%time"):
            body = "\n".join(lines[1:])
            _exec_python_code(body, exec_count)
            wall = time.perf_counter() - t0
            cpu = time.process_time() - c0
            print(f"CPU times: {cpu*1000:.1f} ms | Wall time: {wall*1000:.1f} ms")
        elif first_line.startswith("%%writefile"):
            rest = first_line[len("%%writefile"):].strip()
            append_mode = False
            if rest.startswith("-a "):
                append_mode = True
                rest = rest[3:].strip()
            target_file = rest.strip().strip('"').strip("'")
            if not target_file:
                raise ValueError("%%writefile 需要提供目标文件路径")
            mode = "a" if append_mode else "w"
            body = "\n".join(lines[1:])
            parent = os.path.dirname(target_file)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(target_file, mode, encoding="utf-8") as f:
                f.write(body)
            verb = "Appending to" if append_mode else "Writing"
            print(f"{verb} {target_file}")
        elif first_line in ("%%cmd", "%%bash", "%%sh"):
            _run_shell_command("\n".join(lines[1:]), shell_kind="cmd")
        elif first_line in ("%%powershell", "%%pwsh"):
            _run_shell_command("\n".join(lines[1:]), shell_kind="powershell")
        else:
            # Handle line magics & shell bang lines cleanly by splitting into segments
            py_buf = []

            def _flush_py_buf():
                if not py_buf:
                    return
                chunk = "\n".join(py_buf)
                py_buf.clear()
                if chunk.strip():
                    _exec_python_code(chunk, exec_count)

            for line in lines:
                s = line.strip()
                if s.startswith("!") and not line.startswith((" ", "\t")):
                    _flush_py_buf()
                    _run_shell_command(s[1:].strip(), shell_kind="cmd")
                elif s.startswith("%") and not s.startswith("%%") and not line.startswith((" ", "\t")):
                    _flush_py_buf()
                    parts = s[1:].split(None, 1)
                    magic_name = parts[0].lower() if parts else ""
                    magic_arg = parts[1].strip() if len(parts) > 1 else ""
                    if magic_name == "matplotlib":
                        os.environ["MPLBACKEND"] = "Agg"
                        _ensure_matplotlib_hook()
                    elif magic_name == "pwd":
                        print(os.getcwd())
                    elif magic_name == "cd":
                        target = os.path.expanduser(magic_arg.strip('"').strip("'")) if magic_arg else os.path.expanduser("~")
                        os.chdir(target)
                        print(os.getcwd())
                    elif magic_name == "env":
                        if "=" in magic_arg:
                            k, v = magic_arg.split("=", 1)
                            os.environ[k.strip()] = v.strip()
                            print(f"env: {k.strip()}={v.strip()}")
                        elif magic_arg:
                            print(os.environ.get(magic_arg, ""))
                        else:
                            for k in sorted(os.environ.keys()):
                                print(f"{k}={os.environ[k]}")
                    elif magic_name == "who":
                        names = [v["name"] for v in _collect_variables()]
                        print("  ".join(names) if names else "Interactive namespace is empty.")
                    elif magic_name == "whos":
                        _print_whos()
                    elif magic_name == "reset":
                        _reset_namespace()
                        print("Namespace reset.")
                    elif magic_name == "time":
                        t_start = time.perf_counter()
                        c_start = time.process_time()
                        _exec_python_code(magic_arg, exec_count)
                        print(f"CPU times: {(time.process_time() - c_start)*1000:.1f} ms | Wall time: {(time.perf_counter() - t_start)*1000:.1f} ms")
                    elif magic_name == "pip":
                        _run_shell_command(f'"{sys.executable}" -m pip {magic_arg}', shell_kind="cmd")
                    else:
                        print(f"[Prism Notebook] 已忽略未实现的行魔法: %{magic_name}", file=sys.stderr)
                else:
                    py_buf.append(line)

            _flush_py_buf()

        _flush_matplotlib_figures()
    except BaseException as exc:
        status = "error"
        sys.stdout.flush()
        sys.stderr.flush()
        _flush_matplotlib_figures()
        tb_lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
        # Trim internal kernel runner frames so tracebacks start directly at user's cell code
        cleaned_tb = []
        found_cell = False
        for entry in tb_lines:
            if "<cell-" in entry:
                found_cell = True
            if found_cell or entry.startswith("Traceback") or entry == tb_lines[-1]:
                cleaned_tb.append(entry.rstrip("\n"))
        if len(cleaned_tb) <= 1:
            cleaned_tb = [line.rstrip("\n") for line in tb_lines]
        _send({
            "type": "output",
            "execId": exec_id,
            "cellId": cell_id,
            "output": {
                "output_type": "error",
                "ename": type(exc).__name__,
                "evalue": str(exc),
                "traceback": cleaned_tb,
            },
        })
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        duration_ms = int((time.perf_counter() - t0) * 1000)
        _CURRENT_EXEC["exec_id"] = None
        _CURRENT_EXEC["cell_id"] = None
        _send({
            "type": "done",
            "execId": exec_id,
            "cellId": cell_id,
            "executionCount": exec_count,
            "status": status,
            "durationMs": duration_ms,
        })


def _raise_async_interrupt():
    with _RUNNING_PROC_LOCK:
        sub = _RUNNING_SUBPROC
    if sub is not None:
        try:
            sub.terminate()
        except Exception:
            pass
    try:
        _thread.interrupt_main()
    except Exception:
        pass
    # On Windows, signal CPython's internal _PyOS_SigintEvent so blocking time.sleep() wakes up immediately
    if os.name == "nt":
        try:
            get_evt = ctypes.pythonapi._PyOS_SigintEvent
            get_evt.restype = ctypes.c_void_p
            ev = get_evt()
            if ev:
                ctypes.windll.kernel32.SetEvent(ctypes.c_void_p(ev))
        except Exception:
            pass


def _reader_loop():
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        mtype = msg.get("type")
        if mtype == "interrupt":
            _raise_async_interrupt()
        elif mtype == "inspect_vars":
            req_id = msg.get("reqId", "")
            try:
                variables = _collect_variables()
            except Exception:
                variables = []
            _send({"type": "vars", "reqId": req_id, "variables": variables})
        elif mtype == "shutdown":
            _CMD_QUEUE.put(None)
            return
        else:
            _CMD_QUEUE.put(msg)
    _CMD_QUEUE.put(None)


def main():
    os.environ["MPLBACKEND"] = "Agg"
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    _install_ipython_shim_if_missing()
    _init_namespace()
    sys.stdout = _StreamRedirector("stdout")
    sys.stderr = _StreamRedirector("stderr")

    # Add current working directory to sys.path like Jupyter does
    cwd = os.getcwd()
    if cwd and cwd not in sys.path:
        sys.path.insert(0, cwd)

    reader = threading.Thread(target=_reader_loop, daemon=True)
    reader.start()

    _send({
        "type": "ready",
        "pythonVersion": sys.version.split()[0],
        "executable": sys.executable,
        "cwd": cwd,
        "pid": os.getpid(),
    })

    while True:
        msg = _CMD_QUEUE.get()
        if msg is None:
            break
        mtype = msg.get("type")
        if mtype == "execute":
            _execute_cell(
                msg.get("execId", ""),
                msg.get("cellId", ""),
                msg.get("code", ""),
            )


if __name__ == "__main__":
    main()
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotebookKernelInfo {
    pub session_id: String,
    pub python_executable: String,
    pub python_version: String,
    pub working_dir: String,
    pub pid: u32,
    pub status: String, // "idle" | "busy" | "stopped"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotebookVariable {
    pub name: String,
    pub type_name: String,
    pub shape: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotebookKernelEvent {
    pub session_id: String,
    pub event_type: String, // "started" | "output" | "clear_output" | "done" | "kernel_status" | "kernel_exited"
    pub exec_id: Option<String>,
    pub cell_id: Option<String>,
    pub execution_count: Option<u64>,
    pub status: Option<String>,
    pub duration_ms: Option<u64>,
    pub output: Option<Value>,
    pub message: Option<String>,
}

type EventSink = Arc<dyn Fn(NotebookKernelEvent) + Send + Sync>;

struct ActiveKernel {
    info: NotebookKernelInfo,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pid: u32,
    pending_vars: Arc<Mutex<HashMap<String, mpsc::Sender<Vec<NotebookVariable>>>>>,
}

#[derive(Clone, Default)]
pub struct NotebookKernelManager {
    sessions: Arc<Mutex<HashMap<String, Arc<ActiveKernel>>>>,
}

impl NotebookKernelManager {
    pub fn start_kernel_with_window(
        &self,
        window: WebviewWindow,
        session_id: String,
        python_exe: String,
        working_dir: Option<String>,
    ) -> Result<NotebookKernelInfo, String> {
        let sink: EventSink = Arc::new(move |evt| {
            let _ = window.emit("prism://notebook-event", evt);
        });
        self.start_kernel_internal(session_id, python_exe, working_dir, sink)
    }

    pub fn start_kernel_internal(
        &self,
        session_id: String,
        python_exe: String,
        working_dir: Option<String>,
        event_sink: EventSink,
    ) -> Result<NotebookKernelInfo, String> {
        let trimmed_sid = session_id.trim().to_string();
        if trimmed_sid.is_empty() {
            return Err("Notebook 会话 ID 不能为空".to_string());
        }

        let resolved_py = resolve_python_executable(&python_exe, working_dir.as_deref())?;
        let cwd = resolve_working_dir(working_dir.as_deref());

        // If an identical healthy kernel is already running for this session, reuse it
        if let Ok(guard) = self.sessions.lock() {
            if let Some(existing) = guard.get(&trimmed_sid) {
                let alive = existing
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut c| c.try_wait().ok())
                    .map(|st| st.is_none())
                    .unwrap_or(false);
                if alive
                    && existing
                        .info
                        .python_executable
                        .eq_ignore_ascii_case(&resolved_py)
                {
                    return Ok(existing.info.clone());
                }
            }
        }

        // Stop any stale/different kernel on the same session_id
        let _ = self.stop_kernel(&trimmed_sid);

        let mut cmd = Command::new(&resolved_py);
        cmd.arg("-u")
            .arg("-c")
            .arg(NOTEBOOK_KERNEL_PY)
            .current_dir(&cwd)
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .env("MPLBACKEND", "Agg")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "无法启动 Python Notebook 内核（{}）：{}",
                resolved_py, e
            )
        })?;

        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法打开 Python 内核标准输入管道".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法打开 Python 内核标准输出管道".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法打开 Python 内核标准错误管道".to_string())?;

        let (ready_tx, ready_rx) = mpsc::channel::<Result<(String, String, String, u32), String>>();
        let ready_tx_shared = Arc::new(Mutex::new(Some(ready_tx)));
        let active_exec: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
        let pending_vars: Arc<Mutex<HashMap<String, mpsc::Sender<Vec<NotebookVariable>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let stdin_arc = Arc::new(Mutex::new(stdin));
        let child_arc = Arc::new(Mutex::new(child));

        // Pump stderr (captures fatal startup errors or C-level stderr)
        let stderr_sid = trimmed_sid.clone();
        let stderr_exec = Arc::clone(&active_exec);
        let stderr_sink = Arc::clone(&event_sink);
        let stderr_ready = Arc::clone(&ready_tx_shared);
        std::thread::Builder::new()
            .name(format!("prism-nb-err-{pid}"))
            .spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut startup_err = String::new();
                let mut line_buf = Vec::new();
                loop {
                    line_buf.clear();
                    match reader.read_until(b'\n', &mut line_buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            let text = super::runner::decode_console_bytes(&line_buf);
                            if startup_err.len() < 1024 {
                                startup_err.push_str(&text);
                            }
                            if let Ok(guard) = stderr_exec.lock() {
                                if let Some((ref exec_id, ref cell_id)) = *guard {
                                    (stderr_sink)(NotebookKernelEvent {
                                        session_id: stderr_sid.clone(),
                                        event_type: "output".to_string(),
                                        exec_id: Some(exec_id.clone()),
                                        cell_id: Some(cell_id.clone()),
                                        execution_count: None,
                                        status: None,
                                        duration_ms: None,
                                        output: Some(json!({
                                            "output_type": "stream",
                                            "name": "stderr",
                                            "text": text,
                                        })),
                                        message: None,
                                    });
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                if !startup_err.trim().is_empty() {
                    if let Ok(mut guard) = stderr_ready.lock() {
                        if let Some(tx) = guard.take() {
                            let _ = tx.send(Err(startup_err.trim().to_string()));
                        }
                    }
                }
            })
            .map_err(|e| format!("无法启动内核 stderr 监听线程：{e}"))?;

        // Pump structured JSON-lines from stdout
        let stdout_sid = trimmed_sid.clone();
        let stdout_exec = Arc::clone(&active_exec);
        let stdout_vars = Arc::clone(&pending_vars);
        let stdout_sink = Arc::clone(&event_sink);
        let stdout_ready = Arc::clone(&ready_tx_shared);
        let sessions_ref = Arc::clone(&self.sessions);
        std::thread::Builder::new()
            .name(format!("prism-nb-out-{pid}"))
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut raw_line = Vec::new();
                loop {
                    raw_line.clear();
                    match reader.read_until(b'\n', &mut raw_line) {
                        Ok(0) => break,
                        Ok(_) => {
                            let decoded = super::runner::decode_console_bytes(&raw_line);
                            let trimmed = decoded.trim_end_matches(&['\r', '\n'][..]);
                            if let Some(json_str) = trimmed.strip_prefix(PROTOCOL_PREFIX) {
                                let Ok(val) = serde_json::from_str::<Value>(json_str) else {
                                    continue;
                                };
                                let msg_type = val
                                    .get("type")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                match msg_type {
                                    "ready" => {
                                        let py_ver = val
                                            .get("pythonVersion")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("3.x")
                                            .to_string();
                                        let py_exe = val
                                            .get("executable")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        let py_cwd = val
                                            .get("cwd")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        let py_pid = val
                                            .get("pid")
                                            .and_then(|v| v.as_u64())
                                            .unwrap_or(pid as u64) as u32;
                                        if let Ok(mut guard) = stdout_ready.lock() {
                                            if let Some(tx) = guard.take() {
                                                let _ = tx.send(Ok((py_ver, py_exe, py_cwd, py_pid)));
                                            }
                                        }
                                    }
                                    "started" => {
                                        let exec_id = val
                                            .get("execId")
                                            .and_then(|v| v.as_str())
                                            .map(str::to_string);
                                        let cell_id = val
                                            .get("cellId")
                                            .and_then(|v| v.as_str())
                                            .map(str::to_string);
                                        if let (Some(ref eid), Some(ref cid)) = (&exec_id, &cell_id) {
                                            if let Ok(mut guard) = stdout_exec.lock() {
                                                *guard = Some((eid.clone(), cid.clone()));
                                            }
                                        }
                                        (stdout_sink)(NotebookKernelEvent {
                                            session_id: stdout_sid.clone(),
                                            event_type: "started".to_string(),
                                            exec_id,
                                            cell_id,
                                            execution_count: val
                                                .get("executionCount")
                                                .and_then(|v| v.as_u64()),
                                            status: Some("busy".to_string()),
                                            duration_ms: None,
                                            output: None,
                                            message: None,
                                        });
                                    }
                                    "output" => {
                                        (stdout_sink)(NotebookKernelEvent {
                                            session_id: stdout_sid.clone(),
                                            event_type: "output".to_string(),
                                            exec_id: val
                                                .get("execId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            cell_id: val
                                                .get("cellId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            execution_count: None,
                                            status: None,
                                            duration_ms: None,
                                            output: val.get("output").cloned(),
                                            message: None,
                                        });
                                    }
                                    "clear_output" => {
                                        (stdout_sink)(NotebookKernelEvent {
                                            session_id: stdout_sid.clone(),
                                            event_type: "clear_output".to_string(),
                                            exec_id: val
                                                .get("execId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            cell_id: val
                                                .get("cellId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            execution_count: None,
                                            status: None,
                                            duration_ms: None,
                                            output: None,
                                            message: None,
                                        });
                                    }
                                    "done" => {
                                        if let Ok(mut guard) = stdout_exec.lock() {
                                            *guard = None;
                                        }
                                        (stdout_sink)(NotebookKernelEvent {
                                            session_id: stdout_sid.clone(),
                                            event_type: "done".to_string(),
                                            exec_id: val
                                                .get("execId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            cell_id: val
                                                .get("cellId")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            execution_count: val
                                                .get("executionCount")
                                                .and_then(|v| v.as_u64()),
                                            status: val
                                                .get("status")
                                                .and_then(|v| v.as_str())
                                                .map(str::to_string),
                                            duration_ms: val
                                                .get("durationMs")
                                                .and_then(|v| v.as_u64()),
                                            output: None,
                                            message: None,
                                        });
                                    }
                                    "vars" => {
                                        let req_id = val
                                            .get("reqId")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        let vars: Vec<NotebookVariable> = val
                                            .get("variables")
                                            .cloned()
                                            .and_then(|v| serde_json::from_value(v).ok())
                                            .unwrap_or_default();
                                        if let Ok(mut map) = stdout_vars.lock() {
                                            if let Some(tx) = map.remove(req_id) {
                                                let _ = tx.send(vars);
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            } else if !decoded.is_empty() {
                                // Native C/CUDA library printed directly to fd 1: forward cleanly as stdout
                                if let Ok(guard) = stdout_exec.lock() {
                                    if let Some((ref exec_id, ref cell_id)) = *guard {
                                        (stdout_sink)(NotebookKernelEvent {
                                            session_id: stdout_sid.clone(),
                                            event_type: "output".to_string(),
                                            exec_id: Some(exec_id.clone()),
                                            cell_id: Some(cell_id.clone()),
                                            execution_count: None,
                                            status: None,
                                            duration_ms: None,
                                            output: Some(json!({
                                                "output_type": "stream",
                                                "name": "stdout",
                                                "text": decoded,
                                            })),
                                            message: None,
                                        });
                                    }
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }

                // Notify startup waiter if kernel died before ready
                if let Ok(mut guard) = stdout_ready.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(Err("Python Notebook 内核在初始化阶段意外退出".to_string()));
                    }
                }

                // Remove dead kernel from map if it is still the registered one for this session
                if let Ok(mut map) = sessions_ref.lock() {
                    if map
                        .get(&stdout_sid)
                        .map(|k| k.pid == pid)
                        .unwrap_or(false)
                    {
                        map.remove(&stdout_sid);
                    }
                }

                (stdout_sink)(NotebookKernelEvent {
                    session_id: stdout_sid,
                    event_type: "kernel_exited".to_string(),
                    exec_id: None,
                    cell_id: None,
                    execution_count: None,
                    status: Some("stopped".to_string()),
                    duration_ms: None,
                    output: None,
                    message: Some("Python 内核已停止".to_string()),
                });
            })
            .map_err(|e| format!("无法启动内核 stdout 监听线程：{e}"))?;

        let ready = ready_rx
            .recv_timeout(Duration::from_secs(15))
            .map_err(|_| "等待 Python Notebook 内核启动超时（15 秒）".to_string())??;

        let info = NotebookKernelInfo {
            session_id: trimmed_sid.clone(),
            python_executable: if ready.1.is_empty() {
                resolved_py
            } else {
                ready.1
            },
            python_version: ready.0,
            working_dir: if ready.2.is_empty() { cwd } else { ready.2 },
            pid: ready.3,
            status: "idle".to_string(),
        };

        let kernel = Arc::new(ActiveKernel {
            info: info.clone(),
            stdin: stdin_arc,
            child: child_arc,
            pid,
            pending_vars,
        });

        self.sessions
            .lock()
            .map_err(|_| "Notebook 内核表锁定失败".to_string())?
            .insert(trimmed_sid, kernel);

        Ok(info)
    }

    pub fn execute_cell(
        &self,
        session_id: &str,
        cell_id: &str,
        code: &str,
    ) -> Result<String, String> {
        let kernel = self.get_kernel(session_id)?;
        let exec_id = uuid::Uuid::new_v4().simple().to_string();
        let payload = json!({
            "type": "execute",
            "execId": exec_id,
            "cellId": cell_id,
            "code": code,
        });
        send_kernel_command(&kernel, &payload)?;
        Ok(exec_id)
    }

    pub fn interrupt_kernel(&self, session_id: &str) -> Result<bool, String> {
        let Some(kernel) = self
            .sessions
            .lock()
            .map_err(|_| "Notebook 内核表锁定失败".to_string())?
            .get(session_id)
            .cloned()
        else {
            return Ok(false);
        };
        send_kernel_command(&kernel, &json!({ "type": "interrupt" }))?;
        Ok(true)
    }

    pub fn inspect_variables(&self, session_id: &str) -> Result<Vec<NotebookVariable>, String> {
        let kernel = self.get_kernel(session_id)?;
        let req_id = uuid::Uuid::new_v4().simple().to_string();
        let (tx, rx) = mpsc::channel();
        kernel
            .pending_vars
            .lock()
            .map_err(|_| "变量检查队列锁定失败".to_string())?
            .insert(req_id.clone(), tx);

        if let Err(err) = send_kernel_command(
            &kernel,
            &json!({ "type": "inspect_vars", "reqId": req_id }),
        ) {
            if let Ok(mut map) = kernel.pending_vars.lock() {
                map.remove(&req_id);
            }
            return Err(err);
        }

        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(vars) => Ok(vars),
            Err(_) => {
                if let Ok(mut map) = kernel.pending_vars.lock() {
                    map.remove(&req_id);
                }
                Err("内核正忙，暂时无法读取变量列表（请等待单元格运行完毕后刷新）".to_string())
            }
        }
    }

    pub fn stop_kernel(&self, session_id: &str) -> Result<bool, String> {
        let removed = self
            .sessions
            .lock()
            .map_err(|_| "Notebook 内核表锁定失败".to_string())?
            .remove(session_id);
        let Some(kernel) = removed else {
            return Ok(false);
        };
        terminate_kernel_process(&kernel);
        Ok(true)
    }

    pub fn shutdown_all(&self) {
        let kernels: Vec<Arc<ActiveKernel>> = self
            .sessions
            .lock()
            .map(|mut map| map.drain().map(|(_, k)| k).collect())
            .unwrap_or_default();
        for kernel in kernels {
            terminate_kernel_process(&kernel);
        }
    }

    fn get_kernel(&self, session_id: &str) -> Result<Arc<ActiveKernel>, String> {
        self.sessions
            .lock()
            .map_err(|_| "Notebook 内核表锁定失败".to_string())?
            .get(session_id)
            .cloned()
            .ok_or_else(|| "当前 Notebook 尚未启动 Python 内核，请先点击启动或重启内核".to_string())
    }
}

impl Drop for NotebookKernelManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

fn send_kernel_command(kernel: &ActiveKernel, payload: &Value) -> Result<(), String> {
    let serialized =
        serde_json::to_string(payload).map_err(|e| format!("序列化内核命令失败：{e}"))?;
    let mut stdin = kernel
        .stdin
        .lock()
        .map_err(|_| "内核输入管道锁定失败".to_string())?;
    stdin
        .write_all(serialized.as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("向 Python 内核发送命令失败（内核可能已退出）：{e}"))
}

fn terminate_kernel_process(kernel: &ActiveKernel) {
    let _ = send_kernel_command(kernel, &json!({ "type": "shutdown" }));
    let deadline = Instant::now() + Duration::from_millis(350);
    while Instant::now() < deadline {
        let exited = kernel
            .child
            .lock()
            .ok()
            .and_then(|mut c| c.try_wait().ok())
            .map(|s| s.is_some())
            .unwrap_or(true);
        if exited {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    #[cfg(windows)]
    {
        let _ = Command::new("taskkill.exe")
            .args(["/F", "/T", "/PID", &kernel.pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    if let Ok(mut child) = kernel.child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn resolve_python_executable(requested: &str, working_dir: Option<&str>) -> Result<String, String> {
    let trimmed = requested.trim();
    if !trimmed.is_empty() {
        let p = Path::new(trimmed);
        if super::runner::is_valid_python_exe(p) {
            return Ok(super::paths::normalize_windows_path(trimmed));
        }
    }
    let discovered = super::runner::discover_runtimes(working_dir);
    if let Some(first_py) = discovered.into_iter().find(|r| r.language == "python") {
        return Ok(first_py.executable);
    }
    Err("未在本机找到可用的 Python 解释器，请先安装 Python 或选择有效环境。".to_string())
}

fn resolve_working_dir(requested: Option<&str>) -> String {
    if let Some(dir) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(dir);
        if p.is_dir() {
            return super::paths::normalize_windows_path(dir);
        }
        if let Some(parent) = p.parent().filter(|par| par.is_dir()) {
            return super::paths::normalize_windows_path(&parent.to_string_lossy());
        }
    }
    dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .map(|p| super::paths::normalize_windows_path(&p.to_string_lossy()))
        .unwrap_or_else(|| ".".to_string())
}

/// Minimal valid nbformat 4.5 empty notebook JSON for newly created `.ipynb` files.
pub fn empty_notebook_json() -> String {
    let cell_id = uuid::Uuid::new_v4().simple().to_string();
    let doc = json!({
        "cells": [
            {
                "id": &cell_id[..8],
                "cell_type": "code",
                "execution_count": Value::Null,
                "metadata": {},
                "outputs": [],
                "source": []
            }
        ],
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3 (PrismStudio)",
                "language": "python",
                "name": "python3"
            },
            "language_info": {
                "name": "python"
            }
        },
        "nbformat": 4,
        "nbformat_minor": 5
    });
    serde_json::to_string_pretty(&doc).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find_any_test_python() -> Option<String> {
        super::super::runner::discover_runtimes(None)
            .into_iter()
            .find(|r| r.language == "python")
            .map(|r| r.executable)
    }

    fn wait_for_done(
        rx: &mpsc::Receiver<NotebookKernelEvent>,
        exec_id: &str,
        timeout: Duration,
    ) -> (Vec<NotebookKernelEvent>, NotebookKernelEvent) {
        let deadline = Instant::now() + timeout;
        let mut events = Vec::new();
        while Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(rem) {
                Ok(evt) => {
                    if evt.exec_id.as_deref() == Some(exec_id) {
                        if evt.event_type == "done" {
                            return (events, evt);
                        }
                        events.push(evt);
                    }
                }
                Err(_) => break,
            }
        }
        panic!("Timed out waiting for notebook execution {exec_id} to complete");
    }

    #[test]
    fn empty_notebook_json_is_valid_nbformat_v4() {
        let raw = empty_notebook_json();
        let parsed: Value = serde_json::from_str(&raw).expect("valid JSON");
        assert_eq!(parsed["nbformat"], 4);
        assert_eq!(parsed["nbformat_minor"], 5);
        assert_eq!(parsed["cells"].as_array().unwrap().len(), 1);
        assert_eq!(parsed["cells"][0]["cell_type"], "code");
    }

    #[test]
    fn persistent_kernel_runs_stateful_cells_interrupts_and_inspects_vars() {
        let Some(py_exe) = find_any_test_python() else {
            return;
        };
        let mgr = NotebookKernelManager::default();
        let (tx, rx) = mpsc::channel::<NotebookKernelEvent>();
        let sink: EventSink = Arc::new(move |evt| {
            let _ = tx.send(evt);
        });

        let info = mgr
            .start_kernel_internal("test-nb-1".to_string(), py_exe, None, sink)
            .expect("start Python kernel");
        assert!(info.pid > 0);
        assert!(!info.python_version.is_empty());

        // Cell 1: define variable & print stdout
        let e1 = mgr
            .execute_cell("test-nb-1", "c1", "x = 21\nprint('hello notebook')")
            .expect("exec cell 1");
        let (evts1, done1) = wait_for_done(&rx, &e1, Duration::from_secs(10));
        assert_eq!(done1.status.as_deref(), Some("ok"));
        assert_eq!(done1.execution_count, Some(1));
        assert!(evts1.iter().any(|e| {
            e.event_type == "output"
                && e.output
                    .as_ref()
                    .and_then(|o| o.get("text"))
                    .and_then(|t| t.as_str())
                    .map(|t| t.contains("hello notebook"))
                    .unwrap_or(false)
        }));

        // Cell 2: reuse variable x and verify last-expression execute_result
        let e2 = mgr
            .execute_cell("test-nb-1", "c2", "y = [1, 2, 3]\nx * 2")
            .expect("exec cell 2");
        let (evts2, done2) = wait_for_done(&rx, &e2, Duration::from_secs(10));
        assert_eq!(done2.status.as_deref(), Some("ok"));
        assert_eq!(done2.execution_count, Some(2));
        assert!(evts2.iter().any(|e| {
            e.event_type == "output"
                && e.output
                    .as_ref()
                    .and_then(|o| o.get("output_type"))
                    .and_then(|t| t.as_str())
                    == Some("execute_result")
                && e.output
                    .as_ref()
                    .and_then(|o| o.get("data"))
                    .and_then(|d| d.get("text/plain"))
                    .and_then(|t| t.as_str())
                    == Some("42")
        }));

        // Inspect live variables
        let vars = mgr
            .inspect_variables("test-nb-1")
            .expect("inspect variables");
        assert!(vars.iter().any(|v| v.name == "x" && v.type_name == "int"));
        assert!(vars.iter().any(|v| v.name == "y" && v.shape == "len=3"));

        // Cell 3: Interrupt long-running sleep cleanly without killing kernel
        let e3 = mgr
            .execute_cell("test-nb-1", "c3", "import time\ntime.sleep(8)")
            .expect("exec cell 3");
        std::thread::sleep(Duration::from_millis(250));
        assert!(mgr.interrupt_kernel("test-nb-1").expect("interrupt"));
        let (evts3, done3) = wait_for_done(&rx, &e3, Duration::from_secs(5));
        assert_eq!(done3.status.as_deref(), Some("error"), "events: {evts3:?}");
        assert!(
            evts3.iter().any(|e| {
                e.output
                    .as_ref()
                    .and_then(|o| o.get("ename"))
                    .and_then(|n| n.as_str())
                    == Some("KeyboardInterrupt")
            }),
            "expected KeyboardInterrupt in events: {evts3:?}"
        );

        // Cell 4: Kernel is STILL alive and remembers x!
        let e4 = mgr.execute_cell("test-nb-1", "c4", "x + 1").expect("exec cell 4");
        let (evts4, done4) = wait_for_done(&rx, &e4, Duration::from_secs(10));
        assert_eq!(done4.status.as_deref(), Some("ok"));
        assert!(evts4.iter().any(|e| {
            e.output
                .as_ref()
                .and_then(|o| o.get("data"))
                .and_then(|d| d.get("text/plain"))
                .and_then(|t| t.as_str())
                == Some("22")
        }));

        assert!(mgr.stop_kernel("test-nb-1").expect("stop kernel"));
    }

    #[test]
    fn kernel_captures_matplotlib_png_and_pandas_html_when_installed() {
        let Some(py_exe) = find_any_test_python() else {
            return;
        };
        let mgr = NotebookKernelManager::default();
        let (tx, rx) = mpsc::channel::<NotebookKernelEvent>();
        let sink: EventSink = Arc::new(move |evt| {
            let _ = tx.send(evt);
        });
        mgr.start_kernel_internal("test-nb-rich".to_string(), py_exe, None, sink)
            .expect("start kernel");

        // Test Matplotlib inline PNG capture + HTML display shim
        let code = r#"
from IPython.display import HTML, display
display(HTML("<b>rich html ok</b>"))
try:
    import matplotlib.pyplot as plt
    plt.figure(figsize=(3, 2))
    plt.plot([1, 2, 3], [2, 4, 6])
    plt.title("Test")
    plt.show()
except ImportError:
    pass
"#;
        let e1 = mgr
            .execute_cell("test-nb-rich", "c1", code)
            .expect("exec rich cell");
        let (evts, done) = wait_for_done(&rx, &e1, Duration::from_secs(15));
        assert_eq!(done.status.as_deref(), Some("ok"), "events: {evts:?}");
        assert!(evts.iter().any(|e| {
            e.output
                .as_ref()
                .and_then(|o| o.get("data"))
                .and_then(|d| d.get("text/html"))
                .and_then(|h| h.as_str())
                .map(|h| h.contains("rich html ok"))
                .unwrap_or(false)
        }));
        // If matplotlib is installed (it is on this workstation), assert PNG was captured!
        let has_png = evts.iter().any(|e| {
            e.output
                .as_ref()
                .and_then(|o| o.get("data"))
                .and_then(|d| d.get("image/png"))
                .and_then(|p| p.as_str())
                .map(|p| p.len() > 200)
                .unwrap_or(false)
        });
        assert!(has_png, "Matplotlib inline figure should produce base64 PNG display_data");

        let _ = mgr.stop_kernel("test-nb-rich");
    }
}
