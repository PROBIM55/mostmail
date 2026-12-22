"""Small bounded WBXML codec for Exchange ActiveSync 14.1 (MS-ASWBXML).

Tags are (code-page, local-token) pairs; unknown tags remain representable.
No XML parser, DTDs, entities or network resolution are involved.
"""
from dataclasses import dataclass, field


@dataclass
class Node:
    page: int
    tag: int
    value: str | bytes = ""
    children: list = field(default_factory=list)

    def child(self, page, tag):
        return next((n for n in self.children if (n.page, n.tag) == (page, tag)), None)

    def text(self, page, tag, default=""):
        n = self.child(page, tag)
        return n.value if n is not None else default

    def all(self, page, tag):
        return [n for n in self.children if (n.page, n.tag) == (page, tag)]


def n(page, tag, *children, text=""):
    return Node(page, tag, text, list(children))


def integer(value):
    out = [value & 127]
    while value > 127:
        value >>= 7
        out.insert(0, (value & 127) | 128)
    return bytes(out)


def encode(root):
    out = bytearray(b"\x03\x01\x6a\x00")
    page = 0

    def emit(node):
        nonlocal page
        if page != node.page:
            out.extend((0, node.page))
            page = node.page
        content = bool(node.value) or bool(node.children)
        out.append(node.tag | (64 if content else 0))
        if node.value:
            if isinstance(node.value, bytes):
                out.append(195)
                out.extend(integer(len(node.value)))
                out.extend(node.value)
            else:
                out.append(3)
                out.extend(node.value.encode("utf-8"))
                out.append(0)
        for child in node.children:
            emit(child)
        if content:
            out.append(1)
    emit(root)
    return bytes(out)


CONTROL_RESPONSE_LIMIT = 32 * 1024 * 1024


def decode(data, *, byte_limit=CONTROL_RESPONSE_LIMIT, mime_headers=False):
    if len(data) > byte_limit:
        raise ValueError("WBXML response too large")
    pos = 0

    def byte():
        nonlocal pos
        if pos >= len(data):
            raise ValueError("Truncated WBXML")
        value = data[pos]
        pos += 1
        return value

    def uint():
        value = 0
        for _ in range(5):
            b = byte()
            value = (value << 7) | (b & 127)
            if not b & 128:
                return value
        raise ValueError("WBXML integer overflow")

    def take(size):
        nonlocal pos
        if size < 0 or pos + size > len(data):
            raise ValueError("Truncated WBXML data")
        value = data[pos:pos+size]
        pos += size
        return value

    byte()  # version
    public_id = uint()
    if not public_id:
        uint()
    if uint() != 106:
        raise ValueError("Only UTF-8 WBXML supported")
    table = take(uint())
    page = 0
    stack = []
    roots = []
    count = 0
    while pos < len(data):
        token = byte()
        if token == 0:
            page = byte()
        elif token == 1:
            if not stack:
                raise ValueError("Unexpected WBXML END")
            stack.pop()
        elif token in (3, 131, 195):
            if not stack:
                raise ValueError("WBXML text outside element")
            prefix = mime_headers and len(stack) >= 2 and (
                stack[-2].page, stack[-2].tag, stack[-1].page, stack[-1].tag
            ) == (17, 10, 17, 11)
            size = uint() if token == 195 else None
            if prefix and token in (3, 195):
                end = min(pos + size, len(data)) if size is not None else data.find(b"\0", pos)
                if end < 0:
                    end = len(data)
                split = data.find(b"\r\n\r\n", pos, end)
                if split >= 0:
                    stack[-1].value = bytes(data[pos:split+4])
                    return roots[0]
            if token == 195:
                value = take(size)
            elif token == 131:
                offset = uint()
                end = table.find(b"\0", offset)
                if end < 0:
                    raise ValueError("Invalid WBXML string table")
                value = table[offset:end].decode("utf-8")
            else:
                end = data.find(b"\0", pos)
                if end < 0:
                    raise ValueError("Unterminated WBXML string")
                value = take(end-pos).decode("utf-8")
                byte()
            old = stack[-1].value
            if old and type(old) is not type(value):
                raise ValueError("Mixed WBXML value types")
            stack[-1].value = old + value if old else value
        elif token & 128 or (token & 63) < 5:
            raise ValueError("Unsupported WBXML token")
        else:
            count += 1
            if len(stack) > 64 or count > 200000:
                raise ValueError("WBXML nesting or element limit exceeded")
            node = Node(page, token & 63)
            (stack[-1].children if stack else roots).append(node)
            if token & 64:
                stack.append(node)
    if stack or len(roots) != 1:
        raise ValueError("Incomplete WBXML document")
    return roots[0]
