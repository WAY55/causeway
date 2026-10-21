"""从单张 PNG 生成 Tauri 所需的各尺寸图标（零第三方依赖）。

用法：python tools/make-icons.py <源图.png> <输出目录>
"""

import struct
import sys
import zlib


def read_png(path):
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit("不是 PNG 文件")
    pos, idat = 8, b""
    width = height = depth = color = None
    while pos < len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        kind = data[pos + 4 : pos + 8]
        chunk = data[pos + 8 : pos + 8 + length]
        if kind == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", chunk)
            if depth != 8 or interlace != 0 or color not in (2, 6):
                raise SystemExit("仅支持 8bit 非隔行的 RGB/RGBA PNG")
        elif kind == b"IDAT":
            idat += chunk
        elif kind == b"IEND":
            break
        pos += 12 + length

    raw = zlib.decompress(idat)
    bpp = 4 if color == 6 else 3
    stride = width * bpp
    pixels = bytearray()
    prev = bytearray(stride)
    offset = 0

    for _ in range(height):
        filter_type = raw[offset]
        offset += 1
        line = bytearray(raw[offset : offset + stride])
        offset += stride

        if filter_type == 1:
            for x in range(bpp, stride):
                line[x] = (line[x] + line[x - bpp]) & 0xFF
        elif filter_type == 2:
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 0xFF
        elif filter_type == 3:
            for x in range(stride):
                left = line[x - bpp] if x >= bpp else 0
                line[x] = (line[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif filter_type == 4:
            for x in range(stride):
                a = line[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                predictor = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + predictor) & 0xFF

        if bpp == 3:
            for x in range(width):
                pixels += line[x * 3 : x * 3 + 3] + b"\xff"
        else:
            pixels += line
        prev = line

    return width, height, bytes(pixels)


def resize(src, sw, sh, dw, dh):
    out = bytearray(dw * dh * 4)
    for y in range(dh):
        y0 = y * sh / dh
        y1 = max(y0 + sh / dh, y0 + 1e-9)
        for x in range(dw):
            x0 = x * sw / dw
            x1 = max(x0 + sw / dw, x0 + 1e-9)
            r = g = b = a = 0.0
            total = 0.0
            for sy in range(int(y0), min(int(y1) + 1, sh)):
                for sx in range(int(x0), min(int(x1) + 1, sw)):
                    wy = min(y1, sy + 1) - max(y0, sy)
                    wx = min(x1, sx + 1) - max(x0, sx)
                    weight = max(wy, 0) * max(wx, 0)
                    if weight <= 0:
                        continue
                    i = (sy * sw + sx) * 4
                    r += src[i] * weight
                    g += src[i + 1] * weight
                    b += src[i + 2] * weight
                    a += src[i + 3] * weight
                    total += weight
            if total <= 0:
                total = 1.0
            i = (y * dw + x) * 4
            out[i] = int(r / total)
            out[i + 1] = int(g / total)
            out[i + 2] = int(b / total)
            out[i + 3] = int(a / total)
    return bytes(out)


def write_png(path, width, height, rgba):
    raw = b"".join(
        b"\x00" + rgba[y * width * 4 : (y + 1) * width * 4] for y in range(height)
    )

    def chunk(kind, payload):
        body = struct.pack(">I", len(payload)) + kind + payload
        return body + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as handle:
        handle.write(png)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    source, out_dir = sys.argv[1], sys.argv[2]
    sw, sh, pixels = read_png(source)
    print(f"源图 {sw}x{sh}")

    targets = [("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256)]
    for name, size in targets:
        scaled = resize(pixels, sw, sh, size, size)
        write_png(f"{out_dir}/{name}", size, size, scaled)
        print(f"生成 {name} ({size}x{size})")


if __name__ == "__main__":
    main()
