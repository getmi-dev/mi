// mi-client.zig: non-blocking POSIX native terminal proxy for Mi (`mi`).
//
// Interactive TTY invocations attach to the shared background `mi-runtime ui`
// daemon over a Unix domain socket (~1 MiB client RSS vs ~107 MiB per Bun
// runtime). Subcommands (`host`, `ui`, `stats`, `improve`, `trust`, `instructions`, `skills`, `askpass`),
// `--help`/`--version`, non-TTY runs, and `MI_STANDALONE=1` exec `mi-runtime`
// directly with zero overhead.

const std = @import("std");
const builtin = @import("builtin");
const c = std.c;

const alloc = std.heap.c_allocator;

const STDIN_FILENO: c.fd_t = 0;
const STDOUT_FILENO: c.fd_t = 1;
const STDERR_FILENO: c.fd_t = 2;

const UI_PROTOCOL: u32 = 1;

const FRAME_DATA: u8 = 0x01;
const FRAME_RESIZE: u8 = 0x02;
const FRAME_SIGNAL: u8 = 0x03;
const FRAME_HELLO: u8 = 0x04;
const FRAME_EXIT: u8 = 0x05;
const FRAME_EXEC: u8 = 0x06;
const FRAME_EXEC_DONE: u8 = 0x07;
const FRAME_FALLBACK: u8 = 0x08;
const FRAME_READY: u8 = 0x09;
const FRAME_SUSPEND: u8 = 0x0a;
const FRAME_RESUME: u8 = 0x0b;

const MAX_FRAME_BYTES: u32 = 16 * 1024 * 1024;
const BACKPRESSURE_HIGH: usize = 2 * 1024 * 1024;
const BACKPRESSURE_LOW: usize = 512 * 1024;
const HANDSHAKE_TIMEOUT_MS: i64 = 5000;

const ABNORMAL_RESET =
    "\x1b[?2026l" ++
    "\x1b[<u" ++
    "\x1b[?1004l" ++
    "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l" ++
    "\x1b[?2004l" ++
    "\x1b[0 q" ++
    "\x1b[?1049l\x1b[?25h" ++
    "\x1b]7501;state=clear\x1b\\";

extern "c" fn execv(path: [*:0]const u8, argv: [*:null]const ?[*:0]const u8) c_int;
extern "c" fn execvp(file: [*:0]const u8, argv: [*:null]const ?[*:0]const u8) c_int;

var g_orig_termios: c.termios = undefined;
var g_raw_active: bool = false;
var g_orig_stdout_flags: c_int = -1;
var g_stdout_nonblock_active: bool = false;
var g_sig_pipe: [2]c.fd_t = .{ -1, -1 };

fn nonblockFlag() c_int {
    const o: c.O = .{ .NONBLOCK = true };
    return @intCast(@as(u32, @bitCast(o)));
}

fn setNonblock(fd: c.fd_t) void {
    const flags = c.fcntl(fd, c.F.GETFL);
    if (flags >= 0) {
        _ = c.fcntl(fd, c.F.SETFL, flags | nonblockFlag());
    }
}

fn enableStdoutNonblock() void {
    if (g_stdout_nonblock_active) return;
    const flags = c.fcntl(STDOUT_FILENO, c.F.GETFL);
    if (flags >= 0) {
        g_orig_stdout_flags = flags;
        _ = c.fcntl(STDOUT_FILENO, c.F.SETFL, flags | nonblockFlag());
        g_stdout_nonblock_active = true;
    }
}

fn restoreTty() void {
    if (g_stdout_nonblock_active) {
        _ = c.fcntl(STDOUT_FILENO, c.F.SETFL, g_orig_stdout_flags);
        g_stdout_nonblock_active = false;
    }
    if (g_raw_active) {
        _ = c.tcsetattr(STDIN_FILENO, .NOW, &g_orig_termios);
        g_raw_active = false;
    }
}

fn enterRawMode() bool {
    if (g_raw_active) return true;
    if (c.tcgetattr(STDIN_FILENO, &g_orig_termios) != 0) return false;
    var raw = g_orig_termios;
    // Match libuv UV_TTY_MODE_RAW (preserve c_oflag/OPOST and don't flush unread input).
    raw.iflag.BRKINT = false;
    raw.iflag.ICRNL = false;
    raw.iflag.INPCK = false;
    raw.iflag.ISTRIP = false;
    raw.iflag.IXON = false;
    raw.cflag.CSIZE = .CS8;
    raw.lflag.ECHO = false;
    raw.lflag.ICANON = false;
    raw.lflag.IEXTEN = false;
    raw.lflag.ISIG = false;
    raw.cc[@intFromEnum(c.V.MIN)] = 1;
    raw.cc[@intFromEnum(c.V.TIME)] = 0;
    if (c.tcsetattr(STDIN_FILENO, .NOW, &raw) != 0) return false;
    g_raw_active = true;
    return true;
}

fn setSignalAction(sig: c.SIG, handler: ?c.Sigaction.handler_fn, flags: c_uint) void {
    var sa: c.Sigaction = .{
        .handler = .{ .handler = handler },
        .mask = std.mem.zeroes(c.sigset_t),
        .flags = flags,
    };
    _ = c.sigemptyset(&sa.mask);
    _ = c.sigaction(sig, &sa, null);
}

fn resetSignalsToDefault() void {
    setSignalAction(.PIPE, c.SIG.DFL, 0);
    setSignalAction(.INT, c.SIG.DFL, 0);
    setSignalAction(.TERM, c.SIG.DFL, 0);
    setSignalAction(.HUP, c.SIG.DFL, 0);
    setSignalAction(.WINCH, c.SIG.DFL, 0);
    setSignalAction(.USR2, c.SIG.DFL, 0);
    setSignalAction(.TSTP, c.SIG.DFL, 0);
}

fn onSignal(sig: c.SIG) callconv(.c) void {
    if (g_sig_pipe[1] < 0) return;
    const code: u8 = switch (sig) {
        .WINCH => 'W',
        .INT => 'I',
        .TERM => 'T',
        .HUP => 'H',
        .USR2 => 'U',
        else => 0,
    };
    if (code != 0) {
        const errno_ptr = c._errno();
        const saved = errno_ptr.*;
        const byte = [1]u8{code};
        _ = c.write(g_sig_pipe[1], &byte, 1);
        errno_ptr.* = saved;
    }
}

fn installSignalHandlers() void {
    if (c.pipe(&g_sig_pipe) != 0) {
        g_sig_pipe = .{ -1, -1 };
        return;
    }
    setNonblock(g_sig_pipe[0]);
    setNonblock(g_sig_pipe[1]);
    _ = c.fcntl(g_sig_pipe[0], c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    _ = c.fcntl(g_sig_pipe[1], c.F.SETFD, @as(c_int, c.FD_CLOEXEC));

    const flags: c_uint = c.SA.RESTART;
    setSignalAction(.WINCH, &onSignal, flags);
    setSignalAction(.INT, &onSignal, flags);
    setSignalAction(.TERM, &onSignal, flags);
    setSignalAction(.HUP, &onSignal, flags);
    setSignalAction(.USR2, &onSignal, flags);
}

fn isWouldBlock(err: c.E) bool {
    if (err == .AGAIN) return true;
    if (comptime @hasField(c.E, "WOULDBLOCK")) {
        if (err == .WOULDBLOCK) return true;
    }
    return false;
}

fn monotonicMs() i64 {
    var ts: c.timespec = undefined;
    if (c.clock_gettime(c.CLOCK.MONOTONIC, &ts) != 0) return 0;
    return @as(i64, @intCast(ts.sec)) * 1000 + @divTrunc(@as(i64, @intCast(ts.nsec)), 1_000_000);
}

fn sleepMs(ms: u32) void {
    var req: c.timespec = .{
        .sec = @intCast(ms / 1000),
        .nsec = @intCast(@as(u64, ms % 1000) * 1_000_000),
    };
    var rem: c.timespec = undefined;
    while (c.nanosleep(&req, &rem) < 0) {
        if (c.errno(-1) != .INTR) break;
        req = rem;
    }
}

fn writeAllBlocking(fd: c.fd_t, data: []const u8) bool {
    var off: usize = 0;
    while (off < data.len) {
        const n = c.write(fd, data.ptr + off, data.len - off);
        if (n < 0) {
            const err = c.errno(n);
            if (err == .INTR) continue;
            if (isWouldBlock(err)) {
                var pfd = [1]c.pollfd{.{ .fd = fd, .events = c.POLL.OUT, .revents = 0 }};
                const prc = c.poll(&pfd, 1, 250);
                if (prc <= 0) {
                    if (prc < 0 and c.errno(prc) == .INTR) continue;
                    return false;
                }
                continue;
            }
            return false;
        }
        off += @intCast(n);
    }
    return true;
}

fn readExactBlocking(fd: c.fd_t, buf: []u8, timeout_ms: i64, timed_out: ?*bool) bool {
    if (timed_out) |t| t.* = false;
    if (buf.len == 0) return true;
    const deadline = monotonicMs() + timeout_ms;
    var off: usize = 0;
    while (off < buf.len) {
        const remaining = deadline - monotonicMs();
        if (remaining <= 0) {
            if (timed_out) |t| t.* = true;
            return false;
        }
        const poll_ms: c_int = @intCast(@min(remaining, @as(i64, std.math.maxInt(c_int))));
        var pfd = [1]c.pollfd{.{ .fd = fd, .events = c.POLL.IN, .revents = 0 }};
        const prc = c.poll(&pfd, 1, poll_ms);
        if (prc < 0) {
            if (c.errno(prc) == .INTR) continue;
            return false;
        }
        if (prc == 0) {
            if (timed_out) |t| t.* = true;
            return false;
        }
        if ((pfd[0].revents & (c.POLL.ERR | c.POLL.NVAL)) != 0 and (pfd[0].revents & c.POLL.IN) == 0) {
            return false;
        }
        const n = c.read(fd, buf.ptr + off, buf.len - off);
        if (n < 0) {
            const err = c.errno(n);
            if (err == .INTR or isWouldBlock(err)) continue;
            return false;
        }
        if (n == 0) return false;
        off += @intCast(n);
    }
    return true;
}

fn sendFrameBlocking(fd: c.fd_t, ftype: u8, payload: []const u8) bool {
    var hdr: [5]u8 = undefined;
    hdr[0] = ftype;
    std.mem.writeInt(u32, hdr[1..5], @intCast(payload.len), .big);
    if (!writeAllBlocking(fd, &hdr)) return false;
    if (payload.len > 0 and !writeAllBlocking(fd, payload)) return false;
    return true;
}

fn queryWinSize() struct { cols: u16, rows: u16 } {
    var ws: c.winsize = std.mem.zeroes(c.winsize);
    var cols: u16 = 80;
    var rows: u16 = 24;
    if (c.ioctl(STDOUT_FILENO, @intCast(c.T.IOCGWINSZ), &ws) == 0) {
        if (ws.col > 0) cols = ws.col;
        if (ws.row > 0) rows = ws.row;
    }
    return .{ .cols = cols, .rows = rows };
}

// ── FIFO Byte Queue ───────────────────────────────────────────────────────────────

const ByteQueue = struct {
    buf: std.ArrayListUnmanaged(u8) = .empty,
    head: usize = 0,

    fn deinit(self: *ByteQueue) void {
        self.buf.deinit(alloc);
        self.head = 0;
    }

    fn len(self: *const ByteQueue) usize {
        return self.buf.items.len - self.head;
    }

    fn slice(self: *const ByteQueue) []const u8 {
        return self.buf.items[self.head..];
    }

    fn append(self: *ByteQueue, data: []const u8) !void {
        if (data.len == 0) return;
        if (self.head == self.buf.items.len) {
            self.head = 0;
            self.buf.items.len = 0;
        } else if (self.head > 0 and (self.head >= 65536 or self.head * 2 >= self.buf.items.len)) {
            const rem = self.buf.items.len - self.head;
            std.mem.copyForwards(u8, self.buf.items[0..rem], self.buf.items[self.head..]);
            self.buf.items.len = rem;
            self.head = 0;
        }
        try self.buf.appendSlice(alloc, data);
    }

    fn consume(self: *ByteQueue, n: usize) void {
        self.head += n;
        if (self.head >= self.buf.items.len) {
            self.head = 0;
            self.buf.items.len = 0;
            if (self.buf.capacity > 1024 * 1024) {
                self.buf.shrinkAndFree(alloc, 65536);
            }
        }
    }

    fn enqueueFrame(self: *ByteQueue, ftype: u8, payload: []const u8) !void {
        var hdr: [5]u8 = undefined;
        hdr[0] = ftype;
        std.mem.writeInt(u32, hdr[1..5], @intCast(payload.len), .big);
        try self.append(&hdr);
        if (payload.len > 0) try self.append(payload);
    }

    fn enqueueResize(self: *ByteQueue) !void {
        const ws = queryWinSize();
        var body: [4]u8 = undefined;
        std.mem.writeInt(u16, body[0..2], ws.cols, .big);
        std.mem.writeInt(u16, body[2..4], ws.rows, .big);
        try self.enqueueFrame(FRAME_RESIZE, &body);
    }
};

const FlushStatus = enum { empty, would_block, err };

fn tryFlushFd(fd: c.fd_t, q: *ByteQueue) FlushStatus {
    while (q.len() > 0) {
        const data = q.slice();
        const n = c.write(fd, data.ptr, data.len);
        if (n < 0) {
            const err = c.errno(n);
            if (err == .INTR) continue;
            if (isWouldBlock(err)) return .would_block;
            return .err;
        }
        if (n == 0) return .would_block;
        q.consume(@intCast(n));
    }
    return .empty;
}

/// Drain pending stdout_tx bytes while making forward progress, aborting if stalled
/// for `stall_ms` without writing a single byte or after `max_total_ms` overall.
fn drainStdoutBounded(q: *ByteQueue, stall_ms: i64, max_total_ms: i64) void {
    if (q.len() == 0) return;
    const start_ms = monotonicMs();
    var last_progress_ms = start_ms;

    while (q.len() > 0) {
        const before = q.len();
        switch (tryFlushFd(STDOUT_FILENO, q)) {
            .empty => return,
            .err => return,
            .would_block => {},
        }
        const now = monotonicMs();
        if (q.len() < before) {
            last_progress_ms = now;
        }
        const rem_stall = stall_ms - (now - last_progress_ms);
        const rem_total = max_total_ms - (now - start_ms);
        const wait = @min(rem_stall, rem_total);
        if (wait <= 0) return;

        var pfd = [1]c.pollfd{.{ .fd = STDOUT_FILENO, .events = c.POLL.OUT, .revents = 0 }};
        const rc = c.poll(&pfd, 1, @intCast(wait));
        if (rc < 0) {
            if (c.errno(rc) == .INTR) continue;
            return;
        }
        if (rc == 0) return;
        if ((pfd[0].revents & (c.POLL.ERR | c.POLL.HUP | c.POLL.NVAL)) != 0 and (pfd[0].revents & c.POLL.OUT) == 0) {
            return;
        }
    }
}

// ── UTF-8 Sanitizing JSON Builder ─────────────────────────────────────────────────

fn appendJsonStringSanitized(out: *std.ArrayListUnmanaged(u8), s: []const u8) !void {
    try out.append(alloc, '"');
    var i: usize = 0;
    while (i < s.len) {
        const b = s[i];
        if (b < 0x80) {
            switch (b) {
                '"' => try out.appendSlice(alloc, "\\\""),
                '\\' => try out.appendSlice(alloc, "\\\\"),
                '\x08' => try out.appendSlice(alloc, "\\b"),
                '\x0c' => try out.appendSlice(alloc, "\\f"),
                '\n' => try out.appendSlice(alloc, "\\n"),
                '\r' => try out.appendSlice(alloc, "\\r"),
                '\t' => try out.appendSlice(alloc, "\\t"),
                0x00...0x07, 0x0b, 0x0e...0x1f => {
                    var esc: [6]u8 = undefined;
                    _ = std.fmt.bufPrint(&esc, "\\u{x:0>4}", .{b}) catch unreachable;
                    try out.appendSlice(alloc, &esc);
                },
                else => try out.append(alloc, b),
            }
            i += 1;
            continue;
        }
        const seq_len = std.unicode.utf8ByteSequenceLength(b) catch 0;
        if (seq_len > 1 and i + seq_len <= s.len) {
            if (std.unicode.utf8Decode(s[i .. i + seq_len])) |_| {
                try out.appendSlice(alloc, s[i .. i + seq_len]);
                i += seq_len;
                continue;
            } else |_| {}
        }
        try out.appendSlice(alloc, "\xef\xbf\xbd");
        i += 1;
    }
    try out.append(alloc, '"');
}

// ── Path, Stat & Socket Resolution ────────────────────────────────────────────────

fn getEnvSlice(name: [*:0]const u8) ?[]const u8 {
    const val = c.getenv(name) orelse return null;
    const s = std.mem.span(val);
    if (s.len == 0) return null;
    return s;
}

fn getCwdSlice(buf: []u8) ?[]const u8 {
    if (c.getcwd(buf.ptr, buf.len) == null) return null;
    return std.mem.sliceTo(buf, 0);
}

fn resolveSelfExe(buf: []u8) ?[:0]const u8 {
    if (comptime builtin.os.tag.isDarwin()) {
        var raw: [4096]u8 = undefined;
        var sz: u32 = raw.len;
        if (c._NSGetExecutablePath(&raw, &sz) != 0) return null;
        raw[raw.len - 1] = 0;
        const raw_z: [*:0]const u8 = @ptrCast(&raw);
        if (c.realpath(raw_z, buf.ptr) == null) return null;
        buf[buf.len - 1] = 0;
        const len = std.mem.indexOfScalar(u8, buf, 0) orelse return null;
        return buf[0..len :0];
    } else {
        const n = c.readlink("/proc/self/exe", buf.ptr, buf.len - 1);
        if (n <= 0 or @as(usize, @intCast(n)) >= buf.len) return null;
        const ulen: usize = @intCast(n);
        buf[ulen] = 0;
        return buf[0..ulen :0];
    }
}

fn resolveRuntimePath(self_exe: []const u8, buf: []u8) ?[:0]const u8 {
    if (getEnvSlice("MI_RUNTIME")) |override| {
        if (override.len >= buf.len) return null;
        @memcpy(buf[0..override.len], override);
        buf[override.len] = 0;
        return buf[0..override.len :0];
    }
    const slash = std.mem.lastIndexOfScalar(u8, self_exe, '/') orelse return null;
    const suffix = "/mi-runtime";
    if (slash + suffix.len >= buf.len) return null;
    @memcpy(buf[0..slash], self_exe[0..slash]);
    @memcpy(buf[slash .. slash + suffix.len], suffix);
    buf[slash + suffix.len] = 0;
    const path_z = buf[0 .. slash + suffix.len :0];
    if (c.access(path_z.ptr, c.X_OK) != 0) return null;
    return path_z;
}

fn formatRuntimeStat(runtime_path_z: [*:0]const u8, buf: []u8) ?[]const u8 {
    if (comptime builtin.os.tag == .linux) {
        var stx: std.os.linux.Statx = undefined;
        const rc = std.os.linux.statx(
            std.os.linux.AT.FDCWD,
            runtime_path_z,
            0,
            .{ .INO = true, .SIZE = true, .MTIME = true },
            &stx,
        );
        if (std.os.linux.errno(rc) != .SUCCESS) return null;
        return std.fmt.bufPrint(buf, "{d}:{d}:{d}", .{ stx.ino, stx.size, stx.mtime.sec }) catch null;
    } else if (comptime builtin.os.tag.isDarwin()) {
        var st: c.Stat = undefined;
        if (c.stat(runtime_path_z, &st) != 0) return null;
        return std.fmt.bufPrint(buf, "{d}:{d}:{d}", .{ st.ino, st.size, st.mtime().sec }) catch null;
    } else {
        return null;
    }
}

/// Normalize an absolute or relative POSIX path (matching Node's `path.resolve`).
fn resolvePosixPath(input: []const u8) ![]u8 {
    var combined: std.ArrayListUnmanaged(u8) = .empty;
    defer combined.deinit(alloc);

    if (input.len > 0 and input[0] == '/') {
        try combined.appendSlice(alloc, input);
    } else {
        var cwd_buf: [4096]u8 = undefined;
        const cwd = getCwdSlice(&cwd_buf) orelse return error.CwdFailed;
        try combined.appendSlice(alloc, cwd);
        try combined.append(alloc, '/');
        try combined.appendSlice(alloc, input);
    }

    var parts: std.ArrayListUnmanaged([]const u8) = .empty;
    defer parts.deinit(alloc);

    var it = std.mem.splitScalar(u8, combined.items, '/');
    while (it.next()) |seg| {
        if (seg.len == 0 or std.mem.eql(u8, seg, ".")) continue;
        if (std.mem.eql(u8, seg, "..")) {
            if (parts.items.len > 0) _ = parts.pop();
            continue;
        }
        try parts.append(alloc, seg);
    }

    var out: std.ArrayListUnmanaged(u8) = .empty;
    if (parts.items.len == 0) {
        try out.append(alloc, '/');
        return out.toOwnedSlice(alloc);
    }
    for (parts.items) |seg| {
        try out.append(alloc, '/');
        try out.appendSlice(alloc, seg);
    }
    return out.toOwnedSlice(alloc);
}

const SUN_PATH_MAX: usize = @typeInfo(@FieldType(c.sockaddr.un, "path")).array.len;

fn resolveSocketPath() ?[:0]u8 {
    // 1. Explicit MI_UI_SOCK override.
    if (getEnvSlice("MI_UI_SOCK")) |explicit| {
        if (explicit.len >= SUN_PATH_MAX) return null;
        return alloc.dupeSentinel(u8, explicit, 0) catch null;
    }

    const uid = c.getuid();

    // 2. MI_HOME override.
    if (getEnvSlice("MI_HOME")) |mi_home| {
        const abs_home = resolvePosixPath(mi_home) catch return null;
        defer alloc.free(abs_home);

        const data_dir = if (std.mem.eql(u8, abs_home, "/"))
            alloc.dupe(u8, "/data") catch return null
        else
            std.fmt.allocPrint(alloc, "{s}/data", .{abs_home}) catch return null;
        defer alloc.free(data_dir);

        const candidate = std.fmt.allocPrintSentinel(alloc, "{s}/ui.sock", .{data_dir}, 0) catch return null;
        if (candidate.len < 100 and candidate.len < SUN_PATH_MAX) {
            return candidate;
        }
        alloc.free(candidate);

        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(data_dir, &digest, .{});
        const hex = std.fmt.bytesToHex(digest[0..8], .lower);
        const hashed = std.fmt.allocPrintSentinel(alloc, "/tmp/mi-{d}/ui-{s}.sock", .{ uid, hex }, 0) catch return null;
        if (hashed.len >= SUN_PATH_MAX) {
            alloc.free(hashed);
            return null;
        }
        return hashed;
    }

    // 3. XDG_RUNTIME_DIR (must be absolute).
    if (getEnvSlice("XDG_RUNTIME_DIR")) |xdg| {
        if (xdg[0] == '/') {
            const trimmed = std.mem.trimEnd(u8, xdg, "/");
            const candidate = std.fmt.allocPrintSentinel(alloc, "{s}/mi/ui.sock", .{trimmed}, 0) catch return null;
            if (candidate.len < 100 and candidate.len < SUN_PATH_MAX) {
                return candidate;
            }
            alloc.free(candidate);
        }
    }

    // 4. Default per-user /tmp socket.
    const fallback = std.fmt.allocPrintSentinel(alloc, "/tmp/mi-{d}/ui.sock", .{uid}, 0) catch return null;
    if (fallback.len >= SUN_PATH_MAX) {
        alloc.free(fallback);
        return null;
    }
    return fallback;
}

fn connectUnix(socket_path: [:0]const u8) c.fd_t {
    if (socket_path.len >= SUN_PATH_MAX) return -1;
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) return -1;
    _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));

    var addr: c.sockaddr.un = std.mem.zeroes(c.sockaddr.un);
    addr.family = c.AF.UNIX;
    if (@hasField(c.sockaddr.un, "len")) {
        addr.len = @sizeOf(c.sockaddr.un);
    }
    @memcpy(addr.path[0..socket_path.len], socket_path);
    addr.path[socket_path.len] = 0;

    if (c.connect(fd, @ptrCast(&addr), @sizeOf(c.sockaddr.un)) != 0) {
        _ = c.close(fd);
        return -1;
    }
    return fd;
}

fn spawnUiDaemon(runtime_path: [*:0]const u8) void {
    const pid = c.fork();
    if (pid < 0) return;
    if (pid == 0) {
        _ = c.setsid();
        const grand = c.fork();
        if (grand == 0) {
            resetSignalsToDefault();
            const devnull = c.open("/dev/null", .{ .ACCMODE = .RDWR });
            if (devnull >= 0) {
                _ = c.dup2(devnull, STDIN_FILENO);
                _ = c.dup2(devnull, STDOUT_FILENO);
                _ = c.dup2(devnull, STDERR_FILENO);
                if (devnull > 2) _ = c.close(devnull);
            }
            if (c.getenv("MI_RUNTIME_ENTRY")) |entry| {
                if (entry[0] != 0) {
                    var args = [_:null]?[*:0]const u8{ runtime_path, entry, "ui", null };
                    _ = execv(runtime_path, &args);
                    c._exit(127);
                }
            }
            var args = [_:null]?[*:0]const u8{ runtime_path, "ui", null };
            _ = execv(runtime_path, &args);
            c._exit(127);
        }
        c._exit(0);
    }
    var status: c_int = 0;
    while (c.waitpid(pid, &status, 0) < 0) {
        if (c.errno(-1) != .INTR) break;
    }
}

fn connectOrSpawnDaemon(socket_path: [:0]const u8, runtime_path: [*:0]const u8, force_spawn: bool) c.fd_t {
    if (!force_spawn) {
        const fd = connectUnix(socket_path);
        if (fd >= 0) return fd;
    }
    spawnUiDaemon(runtime_path);
    var elapsed_ms: u32 = 0;
    var wait_ms: u32 = 5;
    while (elapsed_ms < 5000) {
        sleepMs(wait_ms);
        elapsed_ms += wait_ms;
        const fd = connectUnix(socket_path);
        if (fd >= 0) return fd;
        if (wait_ms < 50) {
            wait_ms = @min(wait_ms * 2, 50);
        }
    }
    return -1;
}

fn execRuntimeStandalone(runtime_path: [*:0]const u8, argc: usize, argv: [*][*:0]u8) noreturn {
    restoreTty();
    resetSignalsToDefault();

    const entry_opt: ?[*:0]const u8 = if (c.getenv("MI_RUNTIME_ENTRY")) |e|
        (if (e[0] != 0) e else null)
    else
        null;

    const extra: usize = if (entry_opt != null) 1 else 0;
    const next = alloc.allocSentinel(?[*:0]const u8, argc + extra, null) catch {
        _ = writeAllBlocking(STDERR_FILENO, "mi: out of memory\n");
        c._exit(127);
    };
    next[0] = runtime_path;
    if (entry_opt) |entry| {
        next[1] = entry;
    }
    var i: usize = 1;
    while (i < argc) : (i += 1) {
        next[i + extra] = argv[i];
    }
    _ = execv(runtime_path, next.ptr);
    _ = writeAllBlocking(STDERR_FILENO, "mi: failed to exec mi-runtime\n");
    c._exit(127);
}

fn isPassthroughCommand(argc: usize, argv: [*][*:0]u8) bool {
    if (argc < 2) return false;
    const first = std.mem.span(argv[1]);
    const subcommands = [_][]const u8{
        "host", "ui", "stats", "improve", "trust", "instructions", "skills", "askpass",
        "-h", "--help", "-v", "--version",
    };
    for (subcommands) |cmd| {
        if (std.mem.eql(u8, first, cmd)) return true;
    }
    var i: usize = 1;
    while (i < argc) : (i += 1) {
        const arg = std.mem.span(argv[i]);
        if (std.mem.eql(u8, arg, "-h") or
            std.mem.eql(u8, arg, "--help") or
            std.mem.eql(u8, arg, "-v") or
            std.mem.eql(u8, arg, "--version"))
        {
            return true;
        }
    }
    return false;
}

// ── Frame Payloads & Handlers ─────────────────────────────────────────────────────

fn buildHelloJson(
    runtime_path: [:0]const u8,
    self_path: []const u8,
    argc: usize,
    argv: [*][*:0]u8,
) ![]u8 {
    var out: std.ArrayListUnmanaged(u8) = .empty;
    errdefer out.deinit(alloc);

    var cwd_buf: [4096]u8 = undefined;
    const cwd = getCwdSlice(&cwd_buf) orelse ".";
    const ws = queryWinSize();

    var num_buf: [64]u8 = undefined;
    try out.appendSlice(alloc, "{\"protocol\":");
    try out.appendSlice(alloc, std.fmt.bufPrint(&num_buf, "{d}", .{UI_PROTOCOL}) catch unreachable);

    try out.appendSlice(alloc, ",\"runtimePath\":");
    try appendJsonStringSanitized(&out, runtime_path);

    var stat_buf: [96]u8 = undefined;
    if (formatRuntimeStat(runtime_path.ptr, &stat_buf)) |stat_str| {
        try out.appendSlice(alloc, ",\"runtimeStat\":");
        try appendJsonStringSanitized(&out, stat_str);
    }

    try out.appendSlice(alloc, ",\"selfPath\":");
    try appendJsonStringSanitized(&out, self_path);

    try out.appendSlice(alloc, ",\"cwd\":");
    try appendJsonStringSanitized(&out, cwd);

    try out.appendSlice(alloc, ",\"cols\":");
    try out.appendSlice(alloc, std.fmt.bufPrint(&num_buf, "{d}", .{ws.cols}) catch unreachable);

    try out.appendSlice(alloc, ",\"rows\":");
    try out.appendSlice(alloc, std.fmt.bufPrint(&num_buf, "{d}", .{ws.rows}) catch unreachable);

    try out.appendSlice(alloc, ",\"isTTY\":true,\"argv\":[");
    var i: usize = 0;
    while (i < argc) : (i += 1) {
        if (i > 0) try out.append(alloc, ',');
        try appendJsonStringSanitized(&out, std.mem.span(argv[i]));
    }

    try out.appendSlice(alloc, "],\"env\":{");
    var first = true;
    var env_i: usize = 0;
    while (c.environ[env_i]) |entry_ptr| : (env_i += 1) {
        const entry = std.mem.span(entry_ptr);
        const eq = std.mem.indexOfScalar(u8, entry, '=') orelse continue;
        if (eq == 0) continue;
        if (!first) try out.append(alloc, ',');
        first = false;
        try appendJsonStringSanitized(&out, entry[0..eq]);
        try out.append(alloc, ':');
        try appendJsonStringSanitized(&out, entry[eq + 1 ..]);
    }
    try out.appendSlice(alloc, "}}");

    return out.toOwnedSlice(alloc);
}

const FallbackPayload = struct {
    reason: ?[]const u8 = null,
    respawn: bool = false,
};

const ReloadPayload = struct {
    argv: ?[]const []const u8 = null,
};

const ExitPayload = struct {
    code: i32 = 0,
    stdout: ?[]const u8 = null,
    stderr: ?[]const u8 = null,
    reload: ?ReloadPayload = null,
};

const ExecPayload = struct {
    id: i64 = 0,
    command: ?[]const u8 = null,
    argv: ?[]const []const u8 = null,
    cwd: ?[]const u8 = null,
};

fn handleExitFrame(payload: []const u8, stdout_tx: ?*ByteQueue, sock_fd: c.fd_t) noreturn {
    if (stdout_tx) |q| {
        drainStdoutBounded(q, 250, 5000);
    }
    restoreTty();

    const parsed = std.json.parseFromSlice(ExitPayload, alloc, payload, .{
        .ignore_unknown_fields = true,
    }) catch null;

    var code: c_int = 0;
    if (parsed) |p| {
        const val = p.value;
        code = @intCast(val.code);
        if (val.stderr) |err_out| {
            if (err_out.len > 0) _ = writeAllBlocking(STDERR_FILENO, err_out);
        }
        if (val.stdout) |std_out| {
            if (std_out.len > 0) _ = writeAllBlocking(STDOUT_FILENO, std_out);
        }
        if (val.reload) |rel| {
            if (rel.argv) |rel_argv| {
                if (rel_argv.len > 0) {
                    if (sock_fd >= 0) _ = c.close(sock_fd);
                    resetSignalsToDefault();
                    if (alloc.allocSentinel(?[*:0]const u8, rel_argv.len, null)) |c_argv| {
                        var ok = true;
                        for (rel_argv, 0..) |arg, idx| {
                            if (alloc.dupeSentinel(u8, arg, 0)) |arg_z| {
                                c_argv[idx] = arg_z.ptr;
                            } else |_| {
                                ok = false;
                                break;
                            }
                        }
                        if (ok) {
                            if (c_argv[0]) |exe| {
                                _ = execvp(exe, c_argv.ptr);
                            }
                        }
                    } else |_| {}
                }
            }
        }
    }
    c._exit(code);
}

fn handleSuspendFrame(sock_fd: c.fd_t, stdout_tx: *ByteQueue, sock_tx: *ByteQueue) !void {
    drainStdoutBounded(stdout_tx, 100, 1000);
    restoreTty();
    setSignalAction(.TSTP, c.SIG.DFL, 0);
    _ = c.kill(0, .TSTP);

    // Resumed after SIGCONT.
    _ = enterRawMode();
    enableStdoutNonblock();
    try sock_tx.enqueueResize();
    try sock_tx.enqueueFrame(FRAME_RESUME, &.{});
    _ = tryFlushFd(sock_fd, sock_tx);
}

fn drainExecRx(pid: c.pid_t, sock_fd: c.fd_t, rx: *ByteQueue, stdout_tx: *ByteQueue) bool {
    while (rx.len() >= 5) {
        const data = rx.slice();
        const ftype = data[0];
        const flen = std.mem.readInt(u32, data[1..5], .big);
        if (flen > MAX_FRAME_BYTES) return false;
        const total: usize = 5 + @as(usize, flen);
        if (data.len < total) break;

        if (ftype == FRAME_DATA) {
            if (flen > 0) {
                stdout_tx.append(data[5..total]) catch return false;
            }
            rx.consume(total);
        } else if (ftype == FRAME_EXIT) {
            const copy = alloc.dupe(u8, data[5..total]) catch return false;
            rx.consume(total);
            _ = c.kill(pid, .TERM);
            handleExitFrame(copy, null, sock_fd);
        } else if (ftype == FRAME_EXEC or ftype == FRAME_SUSPEND) {
            // Defer nested exec/suspend frames until the current child exits.
            break;
        } else {
            rx.consume(total);
        }
    }
    return true;
}

fn handleExecFrame(
    sock_fd: c.fd_t,
    payload: []const u8,
    rx: *ByteQueue,
    stdout_tx: *ByteQueue,
    sock_tx: *ByteQueue,
) !void {
    var parsed = std.json.parseFromSlice(ExecPayload, alloc, payload, .{
        .ignore_unknown_fields = true,
    }) catch {
        return;
    };
    defer parsed.deinit();

    const req = parsed.value;
    var exit_code: i32 = 1;
    var sock_broken = false;

    const use_argv = if (req.argv) |a| a.len > 0 else false;
    const use_cmd = !use_argv and (if (req.command) |cmd| cmd.len > 0 else false);

    if (use_argv or use_cmd) {
        drainStdoutBounded(stdout_tx, 100, 1000);
        restoreTty();

        // Prepare all null-terminated arguments BEFORE fork().
        const cwd_z: ?[:0]u8 = if (req.cwd) |cwd_str|
            (if (cwd_str.len > 0) (alloc.dupeSentinel(u8, cwd_str, 0) catch null) else null)
        else
            null;
        defer if (cwd_z) |z| alloc.free(z);

        var owned_args: std.ArrayListUnmanaged([:0]u8) = .empty;
        defer {
            for (owned_args.items) |s| alloc.free(s);
            owned_args.deinit(alloc);
        }

        var c_argv_buf: ?[:null]?[*:0]const u8 = null;
        defer if (c_argv_buf) |b| alloc.free(b);

        var cmd_z: ?[:0]u8 = null;
        defer if (cmd_z) |z| alloc.free(z);

        var ready = false;
        if (use_argv) {
            const raw_argv = req.argv.?;
            if (alloc.allocSentinel(?[*:0]const u8, raw_argv.len, null)) |buf| {
                c_argv_buf = buf;
                ready = true;
                for (raw_argv, 0..) |arg, idx| {
                    const z = alloc.dupeSentinel(u8, arg, 0) catch {
                        ready = false;
                        break;
                    };
                    owned_args.append(alloc, z) catch {
                        alloc.free(z);
                        ready = false;
                        break;
                    };
                    buf[idx] = z.ptr;
                }
            } else |_| {}
        } else if (use_cmd) {
            if (alloc.dupeSentinel(u8, req.command.?, 0)) |z| {
                cmd_z = z;
                ready = true;
            } else |_| {}
        }

        if (ready) {
            const pid = c.fork();
            if (pid == 0) {
                resetSignalsToDefault();
                if (cwd_z) |z| {
                    _ = c.chdir(z.ptr);
                }
                if (use_argv) {
                    const buf = c_argv_buf.?;
                    _ = execvp(buf[0].?, buf.ptr);
                } else {
                    var sh_args = [_:null]?[*:0]const u8{ "/bin/sh", "-c", cmd_z.?.ptr, null };
                    _ = execv("/bin/sh", &sh_args);
                }
                c._exit(127);
            } else if (pid > 0) {
                var status: c_int = 0;
                var got_status = false;
                var child_done = false;
                var exec_io_buf: [32768]u8 = undefined;

                if (!drainExecRx(pid, sock_fd, rx, stdout_tx)) {
                    sock_broken = true;
                }

                while (!child_done) {
                    while (true) {
                        const w = c.waitpid(pid, &status, c.W.NOHANG);
                        if (w == pid) {
                            got_status = true;
                            child_done = true;
                            break;
                        } else if (w < 0) {
                            if (c.errno(w) == .INTR) continue;
                            child_done = true;
                            break;
                        } else {
                            break;
                        }
                    }
                    if (child_done) break;

                    var pfds: [2]c.pollfd = undefined;
                    var nfds: usize = 0;

                    var idx_sig: ?usize = null;
                    if (g_sig_pipe[0] >= 0) {
                        idx_sig = nfds;
                        pfds[nfds] = .{ .fd = g_sig_pipe[0], .events = c.POLL.IN, .revents = 0 };
                        nfds += 1;
                    }

                    var idx_sock: ?usize = null;
                    if (!sock_broken) {
                        idx_sock = nfds;
                        var sock_events: i16 = c.POLL.IN;
                        if (sock_tx.len() > 0) sock_events |= c.POLL.OUT;
                        pfds[nfds] = .{ .fd = sock_fd, .events = sock_events, .revents = 0 };
                        nfds += 1;
                    }

                    if (nfds == 0) {
                        sleepMs(50);
                        continue;
                    }

                    const rc = c.poll(&pfds, @intCast(nfds), 50);
                    if (rc < 0) {
                        if (c.errno(rc) == .INTR) continue;
                        sleepMs(50);
                        continue;
                    }
                    if (rc == 0) continue;

                    if (idx_sig) |i| {
                        if ((pfds[i].revents & c.POLL.IN) != 0) {
                            var sigs: [64]u8 = undefined;
                            while (true) {
                                const sn = c.read(g_sig_pipe[0], &sigs, sigs.len);
                                if (sn <= 0) break;
                                for (sigs[0..@intCast(sn)]) |s| {
                                    switch (s) {
                                        'T' => {
                                            if (!sock_broken) {
                                                sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGTERM") catch {
                                                    sock_broken = true;
                                                };
                                            } else {
                                                _ = c.kill(pid, .TERM);
                                            }
                                        },
                                        'H' => {
                                            if (!sock_broken) {
                                                sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGHUP") catch {
                                                    sock_broken = true;
                                                };
                                            } else {
                                                _ = c.kill(pid, .HUP);
                                            }
                                        },
                                        'U' => {
                                            if (!sock_broken) {
                                                sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGUSR2") catch {
                                                    sock_broken = true;
                                                };
                                            }
                                        },
                                        // Drain 'W' (resize sent after child exits) and 'I' (handled by foreground child).
                                        else => {},
                                    }
                                }
                            }
                            if (!sock_broken and sock_tx.len() > 0) {
                                if (tryFlushFd(sock_fd, sock_tx) == .err) sock_broken = true;
                            }
                        }
                    }

                    if (idx_sock) |i| {
                        const srev = pfds[i].revents;
                        if ((srev & c.POLL.OUT) != 0) {
                            if (tryFlushFd(sock_fd, sock_tx) == .err) sock_broken = true;
                        }
                        if (!sock_broken and (srev & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                            const n = c.read(sock_fd, &exec_io_buf, exec_io_buf.len);
                            if (n > 0) {
                                rx.append(exec_io_buf[0..@intCast(n)]) catch {
                                    sock_broken = true;
                                };
                                if (!sock_broken and !drainExecRx(pid, sock_fd, rx, stdout_tx)) {
                                    sock_broken = true;
                                }
                            } else if (n == 0) {
                                sock_broken = true;
                            } else {
                                const err = c.errno(n);
                                if (err != .INTR and !isWouldBlock(err)) {
                                    sock_broken = true;
                                } else if ((srev & (c.POLL.HUP | c.POLL.ERR)) != 0 and (srev & c.POLL.IN) == 0) {
                                    sock_broken = true;
                                }
                            }
                        }
                    }
                }

                if (got_status) {
                    const ustatus: u32 = @bitCast(status);
                    if (c.W.IFEXITED(ustatus)) {
                        exit_code = @intCast(c.W.EXITSTATUS(ustatus));
                    } else if (c.W.IFSIGNALED(ustatus)) {
                        exit_code = 128 + @as(i32, @intCast(@intFromEnum(c.W.TERMSIG(ustatus))));
                    }
                }
            }
        }

        if (sock_broken) {
            return error.SocketClosed;
        }

        _ = enterRawMode();
        enableStdoutNonblock();
        if (stdout_tx.len() > 0) {
            if (tryFlushFd(STDOUT_FILENO, stdout_tx) == .err) return error.StdoutClosed;
        }
        try sock_tx.enqueueResize();
    }

    var reply_buf: [96]u8 = undefined;
    const reply = std.fmt.bufPrint(&reply_buf, "{{\"id\":{d},\"code\":{d}}}", .{ req.id, exit_code }) catch return;
    try sock_tx.enqueueFrame(FRAME_EXEC_DONE, reply);
    if (tryFlushFd(sock_fd, sock_tx) == .err) return error.SocketClosed;
}

// ── Main ──────────────────────────────────────────────────────────────────────────

pub export fn main(argc_raw: c_int, argv_raw: [*][*:0]u8) callconv(.c) c_int {
    setSignalAction(.PIPE, c.SIG.IGN, 0);

    const argc: usize = if (argc_raw > 0) @intCast(argc_raw) else 0;

    var self_exe_buf: [4096]u8 = undefined;
    const self_exe = resolveSelfExe(&self_exe_buf) orelse {
        _ = writeAllBlocking(STDERR_FILENO, "mi: failed to resolve executable path\n");
        return 1;
    };

    var runtime_buf: [4096]u8 = undefined;
    const runtime_path = resolveRuntimePath(self_exe, &runtime_buf) orelse {
        _ = writeAllBlocking(STDERR_FILENO, "mi: mi-runtime not found beside executable\n");
        return 1;
    };

    const standalone = getEnvSlice("MI_STANDALONE");
    const is_standalone = if (standalone) |s| std.mem.eql(u8, s, "1") else false;
    if (is_standalone or
        isPassthroughCommand(argc, argv_raw) or
        c.isatty(STDIN_FILENO) == 0 or
        c.isatty(STDOUT_FILENO) == 0)
    {
        execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
    }

    const socket_path = resolveSocketPath() orelse {
        execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
    };
    defer alloc.free(socket_path);

    // Preserve argv[0] when invoked by PATH name (e.g. "mi") or absolute symlink so /reload picks up upgrades via execvp.
    const self_path: []const u8 = blk: {
        if (argc > 0) {
            const a0 = std.mem.span(argv_raw[0]);
            if (a0.len > 0 and (a0[0] == '/' or std.mem.indexOfScalar(u8, a0, '/') == null)) {
                break :blk a0;
            }
        }
        break :blk self_exe;
    };

    var sock_fd: c.fd_t = -1;
    var attempt: u8 = 0;
    while (attempt < 2) : (attempt += 1) {
        sock_fd = connectOrSpawnDaemon(socket_path, runtime_path.ptr, attempt > 0);
        if (sock_fd < 0) execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);

        const hello = buildHelloJson(runtime_path, self_path, argc, argv_raw) catch {
            _ = c.close(sock_fd);
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        };
        const sent = sendFrameBlocking(sock_fd, FRAME_HELLO, hello);
        alloc.free(hello);
        if (!sent) {
            _ = c.close(sock_fd);
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        }

        const handshake_deadline = monotonicMs() + HANDSHAKE_TIMEOUT_MS;
        var hdr: [5]u8 = undefined;
        var hdr_timed_out = false;
        if (!readExactBlocking(sock_fd, &hdr, handshake_deadline - monotonicMs(), &hdr_timed_out)) {
            _ = c.close(sock_fd);
            if (attempt == 0 and !hdr_timed_out) continue;
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        }
        const ftype = hdr[0];
        const flen = std.mem.readInt(u32, hdr[1..5], .big);
        if (flen > MAX_FRAME_BYTES) {
            _ = c.close(sock_fd);
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        }

        var empty_body: [0]u8 = .{};
        const body: []u8 = if (flen > 0)
            alloc.alloc(u8, flen) catch {
                _ = c.close(sock_fd);
                execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
            }
        else
            &empty_body;

        if (flen > 0 and !readExactBlocking(sock_fd, body, handshake_deadline - monotonicMs(), null)) {
            alloc.free(body);
            _ = c.close(sock_fd);
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        }

        if (ftype == FRAME_READY) {
            if (flen > 0) alloc.free(body);
            break;
        }
        if (ftype == FRAME_EXIT) {
            handleExitFrame(if (flen > 0) body else "{}", null, sock_fd);
        }
        if (ftype == FRAME_FALLBACK) {
            var respawn = false;
            if (flen > 0) {
                if (std.json.parseFromSlice(FallbackPayload, alloc, body, .{ .ignore_unknown_fields = true })) |p| {
                    respawn = p.value.respawn;
                    p.deinit();
                } else |_| {}
                alloc.free(body);
            }
            _ = c.close(sock_fd);
            if (respawn and attempt == 0) {
                sleepMs(50);
                continue;
            }
            execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
        }

        if (flen > 0) alloc.free(body);
        _ = c.close(sock_fd);
        execRuntimeStandalone(runtime_path.ptr, argc, argv_raw);
    }

    _ = enterRawMode();
    enableStdoutNonblock();
    setNonblock(sock_fd);
    installSignalHandlers();

    var rx: ByteQueue = .{};
    defer rx.deinit();
    var stdout_tx: ByteQueue = .{};
    defer stdout_tx.deinit();
    var sock_tx: ByteQueue = .{};
    defer sock_tx.deinit();

    sock_tx.enqueueResize() catch {};
    _ = tryFlushFd(sock_fd, &sock_tx);

    var sock_read_paused = false;
    var io_buf: [32768]u8 = undefined;

    proxy_loop: while (true) {
        if (stdout_tx.len() > BACKPRESSURE_HIGH) {
            sock_read_paused = true;
        } else if (stdout_tx.len() < BACKPRESSURE_LOW) {
            sock_read_paused = false;
        }

        var pfds: [4]c.pollfd = undefined;
        var nfds: usize = 0;

        var idx_sig: ?usize = null;
        if (g_sig_pipe[0] >= 0) {
            idx_sig = nfds;
            pfds[nfds] = .{ .fd = g_sig_pipe[0], .events = c.POLL.IN, .revents = 0 };
            nfds += 1;
        }

        var idx_stdin: ?usize = null;
        if (sock_tx.len() <= BACKPRESSURE_HIGH) {
            idx_stdin = nfds;
            pfds[nfds] = .{ .fd = STDIN_FILENO, .events = c.POLL.IN, .revents = 0 };
            nfds += 1;
        }

        const idx_sock = nfds;
        var sock_events: i16 = 0;
        if (!sock_read_paused) sock_events |= c.POLL.IN;
        if (sock_tx.len() > 0) sock_events |= c.POLL.OUT;
        pfds[nfds] = .{ .fd = sock_fd, .events = sock_events, .revents = 0 };
        nfds += 1;

        var idx_stdout: ?usize = null;
        if (stdout_tx.len() > 0) {
            idx_stdout = nfds;
            pfds[nfds] = .{ .fd = STDOUT_FILENO, .events = c.POLL.OUT, .revents = 0 };
            nfds += 1;
        }

        const rc = c.poll(&pfds, @intCast(nfds), -1);
        if (rc < 0) {
            if (c.errno(rc) == .INTR) continue;
            break :proxy_loop;
        }

        // 1. Signals (always highest priority, never blocked by stdout backpressure).
        if (idx_sig) |i| {
            if ((pfds[i].revents & c.POLL.IN) != 0) {
                var sigs: [64]u8 = undefined;
                var need_resize = false;
                while (true) {
                    const sn = c.read(g_sig_pipe[0], &sigs, sigs.len);
                    if (sn <= 0) break;
                    for (sigs[0..@intCast(sn)]) |s| {
                        switch (s) {
                            'W' => need_resize = true,
                            'I' => sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGINT") catch break :proxy_loop,
                            'T' => sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGTERM") catch break :proxy_loop,
                            'H' => sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGHUP") catch break :proxy_loop,
                            'U' => sock_tx.enqueueFrame(FRAME_SIGNAL, "SIGUSR2") catch break :proxy_loop,
                            else => {},
                        }
                    }
                }
                if (need_resize) {
                    sock_tx.enqueueResize() catch break :proxy_loop;
                }
                if (tryFlushFd(sock_fd, &sock_tx) == .err) break :proxy_loop;
            }
        }

        // 2. User input from STDIN (Ctrl+C, ESC, keys never blocked by stdout backpressure).
        if (idx_stdin) |i| {
            const rev = pfds[i].revents;
            if ((rev & c.POLL.IN) != 0) {
                const n = c.read(STDIN_FILENO, &io_buf, io_buf.len);
                if (n > 0) {
                    sock_tx.enqueueFrame(FRAME_DATA, io_buf[0..@intCast(n)]) catch break :proxy_loop;
                    if (tryFlushFd(sock_fd, &sock_tx) == .err) break :proxy_loop;
                } else if (n == 0) {
                    break :proxy_loop;
                } else {
                    const err = c.errno(n);
                    if (err != .INTR and !isWouldBlock(err)) break :proxy_loop;
                }
            } else if ((rev & (c.POLL.HUP | c.POLL.ERR | c.POLL.NVAL)) != 0) {
                break :proxy_loop;
            }
        }

        // 3. Drain queued terminal output to STDOUT.
        if (idx_stdout) |i| {
            const rev = pfds[i].revents;
            if ((rev & c.POLL.OUT) != 0) {
                if (tryFlushFd(STDOUT_FILENO, &stdout_tx) == .err) break :proxy_loop;
            } else if ((rev & (c.POLL.ERR | c.POLL.HUP | c.POLL.NVAL)) != 0) {
                break :proxy_loop;
            }
        }

        // 4. Socket write & read.
        const srev = pfds[idx_sock].revents;
        if ((srev & c.POLL.OUT) != 0) {
            if (tryFlushFd(sock_fd, &sock_tx) == .err) break :proxy_loop;
        }
        if ((srev & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
            if (!sock_read_paused or (srev & (c.POLL.HUP | c.POLL.ERR)) != 0) {
                const n = c.read(sock_fd, &io_buf, io_buf.len);
                if (n > 0) {
                    rx.append(io_buf[0..@intCast(n)]) catch break :proxy_loop;

                    while (rx.len() >= 5) {
                        const data = rx.slice();
                        const ftype = data[0];
                        const flen = std.mem.readInt(u32, data[1..5], .big);
                        if (flen > MAX_FRAME_BYTES) break :proxy_loop;
                        const total: usize = 5 + @as(usize, flen);
                        if (data.len < total) break;

                        if (ftype == FRAME_DATA) {
                            if (flen > 0) {
                                stdout_tx.append(data[5..total]) catch break :proxy_loop;
                                if (tryFlushFd(STDOUT_FILENO, &stdout_tx) == .err) break :proxy_loop;
                            }
                            rx.consume(total);
                        } else if (ftype == FRAME_EXIT) {
                            const copy = alloc.dupe(u8, data[5..total]) catch break :proxy_loop;
                            rx.consume(total);
                            handleExitFrame(copy, &stdout_tx, sock_fd);
                        } else if (ftype == FRAME_EXEC) {
                            const copy = alloc.dupe(u8, data[5..total]) catch break :proxy_loop;
                            defer alloc.free(copy);
                            rx.consume(total);
                            handleExecFrame(sock_fd, copy, &rx, &stdout_tx, &sock_tx) catch break :proxy_loop;
                        } else if (ftype == FRAME_SUSPEND) {
                            rx.consume(total);
                            handleSuspendFrame(sock_fd, &stdout_tx, &sock_tx) catch break :proxy_loop;
                        } else {
                            rx.consume(total);
                        }
                    }
                } else if (n == 0) {
                    break :proxy_loop;
                } else {
                    const err = c.errno(n);
                    if (err != .INTR and !isWouldBlock(err)) break :proxy_loop;
                    if ((srev & (c.POLL.HUP | c.POLL.ERR)) != 0 and (srev & c.POLL.IN) == 0) {
                        break :proxy_loop;
                    }
                }
            }
        }
    }

    _ = c.close(sock_fd);
    restoreTty();
    _ = writeAllBlocking(STDOUT_FILENO, ABNORMAL_RESET);
    return 1;
}
