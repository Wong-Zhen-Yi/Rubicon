"""Rubicon terminal formatter and interactive REPL interface."""

import json
import os
import sys

_RESET = "\033[0m"
_BOLD = "\033[1m"
_DIM = "\033[2m"
_CYAN = "\033[38;5;80m"
_GOLD = "\033[38;5;214m"
_GRAY = "\033[38;5;245m"


def _supports_color() -> bool:
    if os.environ.get("NO_COLOR") or os.environ.get("CLI_ANYTHING_NO_COLOR"):
        return False
    return bool(getattr(sys.stdout, "isatty", lambda: False)())


def _scalar_str(value, max_len: int = 64) -> str:
    if value is None:
        return "-"
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        text = value.replace("\n", " ")
        return text if len(text) <= max_len else text[: max_len - 1] + "…"
    if isinstance(value, list):
        if not value:
            return "[]"
        if all(isinstance(v, (str, int, float, bool)) for v in value):
            joined = ", ".join(_scalar_str(v, 24) for v in value)
            return joined if len(joined) <= max_len else f"{len(value)} items"
        return f"[{len(value)} items]"
    if isinstance(value, dict):
        return f"{{{len(value)} fields}}"
    return str(value)


def _format_table(rows: list[dict], max_cols: int = 6, max_width: int = 44) -> str:
    if not rows:
        return "(empty)"
    # Prefer compact scalar columns first.
    keys: list[str] = []
    for row in rows:
        for key, value in row.items():
            if key not in keys and not isinstance(value, dict):
                keys.append(key)
    columns = keys[:max_cols] or list(rows[0].keys())[:max_cols]
    rendered = [[_scalar_str(row.get(col), max_width) for col in columns] for row in rows]
    widths = [min(max_width, max(len(col), *(len(r[i]) for r in rendered))) for i, col in enumerate(columns)]
    header = "  ".join(col.ljust(widths[i]) for i, col in enumerate(columns))
    sep = "  ".join("─" * widths[i] for i in range(len(columns)))
    body = ["  ".join(r[i].ljust(widths[i]) for i in range(len(columns))) for r in rendered]
    return "\n".join([header, sep, *body])


def format_result(result, indent: int = 0) -> str:
    """Format an API payload as readable tables and key-value summaries."""
    prefix = " " * indent
    if isinstance(result, list):
        if not result:
            return f"{prefix}(empty)"
        if all(isinstance(item, dict) for item in result):
            return "\n".join(prefix + line for line in _format_table(result).splitlines())
        return "\n".join(f"{prefix}- {_scalar_str(item, 80)}" for item in result)
    if isinstance(result, dict):
        if not result:
            return f"{prefix}(empty)"
        lines: list[str] = []
        scalars = [(k, v) for k, v in result.items() if not isinstance(v, (dict, list))]
        nested = [(k, v) for k, v in result.items() if isinstance(v, (dict, list))]
        if scalars:
            width = max(len(k) for k, _ in scalars)
            for k, v in scalars:
                lines.append(f"{prefix}{k.ljust(width)}  {_scalar_str(v, 96)}")
        for k, v in nested:
            if isinstance(v, list):
                if not v:
                    lines.append(f"{prefix}{k}: (empty)")
                elif all(isinstance(x, (str, int, float, bool)) for x in v):
                    lines.append(f"{prefix}{k}: {_scalar_str(v, 96)}")
                else:
                    lines.append(f"{prefix}{k} ({len(v)}):")
                    lines.append(format_result(v, indent=indent + 2))
            elif isinstance(v, dict):
                if not v:
                    lines.append(f"{prefix}{k}: (empty)")
                else:
                    lines.append(f"{prefix}{k}:")
                    lines.append(format_result(v, indent=indent + 2))
        return "\n".join(lines)
    return f"{prefix}{json.dumps(result)}"


class ReplSkin:
    """Minimal interactive REPL presentation for Rubicon."""

    def __init__(self, version: str = "0.1.0"):
        self.version = version
        self._color = _supports_color()

    def _c(self, code: str, text: str) -> str:
        return f"{code}{text}{_RESET}" if self._color else text

    def print_banner(self):
        title = f"{self._c(_CYAN + _BOLD, '◆')} {self._c(_GOLD + _BOLD, 'Rubicon CLI')} {self._c(_DIM, f'v{self.version}')}"
        tip = self._c(_GRAY, "Type 'help' for commands, 'quit' or Ctrl-D to exit.")
        print(f"{title}\n{tip}\n")

    def prompt_text(self) -> str:
        if self._color:
            return f"{_CYAN}◆{_RESET} {_GOLD}{_BOLD}rubicon{_RESET} {_GRAY}❯{_RESET} "
        return "rubicon> "

    def help(self, commands: dict[str, str]):
        width = max((len(name) for name in commands), default=0)
        print(self._c(_GOLD + _BOLD, "Commands"))
        for name, desc in sorted(commands.items()):
            print(f"  {self._c(_CYAN, name.ljust(width))}  {self._c(_GRAY, desc)}")
        print()

    def print_goodbye(self):
        print(self._c(_GRAY, "Goodbye."))

    def create_prompt_session(self, *, persist_history: bool = False):
        try:
            from prompt_toolkit import PromptSession
            from prompt_toolkit.auto_suggest import AutoSuggestFromHistory
            from prompt_toolkit.history import InMemoryHistory
            from prompt_toolkit.styles import Style

            style = Style.from_dict({
                "icon": "#5fd7d7 bold",
                "name": "#ffaf00 bold",
                "arrow": "#808080",
            })
            return PromptSession(
                history=InMemoryHistory(),
                auto_suggest=AutoSuggestFromHistory(),
                style=style,
                enable_history_search=True,
            )
        except ImportError:
            return None

    def get_input(self, pt_session) -> str:
        if pt_session is not None:
            from prompt_toolkit.formatted_text import FormattedText
            tokens = [("class:icon", "◆ "), ("class:name", "rubicon"), ("class:arrow", " ❯ ")]
            return pt_session.prompt(FormattedText(tokens)).strip()
        return input(self.prompt_text()).strip()
