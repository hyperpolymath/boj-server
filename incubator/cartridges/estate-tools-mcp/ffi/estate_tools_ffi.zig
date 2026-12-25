// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// estate_tools_ffi.zig: run two of the estate's own command-line tools,
// `plasma` and `har`, in their read-only modes.
//
// Permission, matching abi/EstateToolsMcp/SafeExec.idr. A tool runs only if
//   1. its name is in ESTATE_TOOLS_ALLOW (comma-separated; unset means none),
//   2. ESTATE_TOOLS_ROOT is set, and every path resolves to somewhere under it
//      after symbolic links are followed, and
//   3. the program is found: PLASMA_BIN or HAR_BIN, else a search of PATH.
// There is no shell. Arguments go to the program as a list, the command words
// are fixed here, and the child sees only PATH, HOME and NO_COLOR.
//
// A refusal returns RC_SUCCESS with {"ok":false,...}. boj-invoke drops the body
// of any other return code, so this is the only way the caller sees the reason.

const std = @import("std");
pub const shim = @import("cartridge_shim.zig");

const Allocator = std.mem.Allocator;
const Value = std.json.Value;

const NAME: [*:0]const u8 = "estate-tools-mcp";
const VERSION: [*:0]const u8 = "0.1.0";
const TIMEOUT_S = 25; // under the host's own 30 s limit
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_REPORT = 48 * 1024; // boj-invoke has a 64 KiB buffer
const MAX_ARG = 256;

pub const Program = enum {
    plasma,
    har,

    fn override(p: Program) [*:0]const u8 {
        return switch (p) {
            .plasma => "PLASMA_BIN",
            .har => "HAR_BIN",
        };
    }
};

/// Same order and meaning as `decide` in the ABI module.
pub const Decision = enum(u8) { run = 0, not_allowed = 1, no_root = 2, outside_root = 3, absent = 4 };

pub fn decide(allowed: bool, has_root: bool, inside: bool, found: bool) Decision {
    if (!allowed) return .not_allowed;
    if (!has_root) return .no_root;
    if (!inside) return .outside_root;
    if (!found) return .absent;
    return .run;
}

export fn estate_tools_decide(allowed: c_int, has_root: c_int, inside: c_int, found: c_int) callconv(.c) c_int {
    return @intFromEnum(decide(allowed != 0, has_root != 0, inside != 0, found != 0));
}

fn reason(d: Decision) []const u8 {
    return switch (d) {
        .run => "allowed",
        .not_allowed => "This tool is not in ESTATE_TOOLS_ALLOW. Nothing was run.",
        .no_root => "ESTATE_TOOLS_ROOT is not set to a folder that exists. Nothing was run.",
        .outside_root => "The path is missing or is not under ESTATE_TOOLS_ROOT. Nothing was run.",
        .absent => "The program is not installed: it was not found on PATH, and its _BIN variable names no executable file.",
    };
}

fn listed(list: []const u8, name: []const u8) bool {
    var it = std.mem.splitScalar(u8, list, ',');
    while (it.next()) |raw| if (std.mem.eql(u8, std.mem.trim(u8, raw, " \t"), name)) return true;
    return false;
}

/// True when `path` is `root` or below it. Both must already be resolved.
pub fn isUnder(root: []const u8, path: []const u8) bool {
    if (!std.mem.startsWith(u8, path, root)) return false;
    return path.len == root.len or std.mem.endsWith(u8, root, "/") or path[root.len] == '/';
}

fn resolve(a: Allocator, path: []const u8) ?[]const u8 {
    if (path.len == 0 or !std.fs.path.isAbsolute(path)) return null;
    if (std.mem.indexOfScalar(u8, path, 0) != null) return null;
    return std.Io.Dir.cwd().realPathFileAlloc(shim.io(), path, a) catch null;
}

fn executable(path: []const u8) bool {
    if (!std.fs.path.isAbsolute(path)) return false;
    const stat = std.Io.Dir.cwd().statFile(shim.io(), path, .{}) catch return false;
    if (stat.kind != .file) return false;
    std.Io.Dir.cwd().access(shim.io(), path, .{ .execute = true }) catch return false;
    return true;
}

/// An override that is set but wrong counts as absent. Falling back to PATH
/// would run a different program from the one the operator named.
fn find(a: Allocator, p: Program) ?[]const u8 {
    if (shim.getenv(p.override())) |path| return if (executable(path)) path else null;
    var it = std.mem.splitScalar(u8, shim.getenv("PATH") orelse return null, ':');
    while (it.next()) |dir| {
        const path = std.fs.path.join(a, &.{ dir, @tagName(p) }) catch return null;
        if (executable(path)) return path;
    }
    return null;
}

const Outcome = union(enum) {
    refused: struct { code: []const u8, detail: []const u8 },
    ran: struct { exit_code: u8, stdout: []const u8, stderr: []const u8 },
};

fn refuse(code: []const u8, detail: []const u8) Outcome {
    return .{ .refused = .{ .code = code, .detail = detail } };
}

/// Run `p`. Each entry of `paths` is an index into `args` holding a path from
/// the caller; it is replaced by its resolved form before the program sees it.
fn run(a: Allocator, p: Program, args: []const []const u8, paths: []const usize) !Outcome {
    const allowed = listed(shim.getenv("ESTATE_TOOLS_ALLOW") orelse "", @tagName(p));
    const root = resolve(a, shim.getenv("ESTATE_TOOLS_ROOT") orelse "");
    const bin = find(a, p);

    const argv = try a.alloc([]const u8, args.len + 1);
    @memcpy(argv[1..], args);
    var inside = root != null;
    for (paths) |i| {
        const real = resolve(a, args[i]);
        inside = inside and real != null and isUnder(root.?, real.?);
        if (real) |r| argv[i + 1] = r;
    }
    const d = decide(allowed, root != null, inside, bin != null);
    if (d != .run) return refuse(@tagName(d), reason(d));
    argv[0] = bin.?;

    var env = std.process.Environ.Map.init(a);
    for ([_][*:0]const u8{ "PATH", "HOME" }) |k| if (shim.getenv(k)) |v| try env.put(std.mem.span(k), v);
    try env.put("NO_COLOR", "1");

    const r = std.process.run(a, shim.io(), .{
        .argv = argv,
        .cwd = .{ .path = root.? },
        .environ_map = &env,
        .stdout_limit = .limited(MAX_STDOUT),
        .stderr_limit = .limited(4096),
        .timeout = .{ .duration = .{ .raw = .fromSeconds(TIMEOUT_S), .clock = .awake } },
    }) catch |e| return switch (e) {
        error.Timeout => refuse("timeout", "The program was stopped after 25 seconds."),
        error.StreamTooLong => refuse("output_too_large", "The program wrote more than this cartridge can return. Run it by hand."),
        else => refuse("could_not_run", @errorName(e)),
    };
    return switch (r.term) {
        .exited => |code| .{ .ran = .{ .exit_code = code, .stdout = r.stdout, .stderr = r.stderr } },
        else => refuse("killed", "The program was ended by a signal."),
    };
}

// ── Arguments ────────────────────────────────────────────────────────

const Bad = error{BadArgs};

fn text(args: Value, key: []const u8) Bad!?[]const u8 {
    const v = args.object.get(key) orelse return null;
    return if (v == .string and v.string.len > 0) v.string else error.BadArgs;
}

/// A word handed to `har`. A leading dash is refused so that a value can never
/// be read as an option.
fn word(s: []const u8) Bad![]const u8 {
    if (s.len == 0 or s.len > MAX_ARG or s[0] == '-') return error.BadArgs;
    for (s) |c| if (c < 0x20 or c == 0x7f) return error.BadArgs;
    return s;
}

// ── Tools ────────────────────────────────────────────────────────────

fn encode(a: Allocator, v: anytype) ![]const u8 {
    return std.json.Stringify.valueAlloc(a, v, .{});
}

fn failure(a: Allocator, code: []const u8, detail: []const u8) ![]const u8 {
    return encode(a, .{ .ok = false, .@"error" = code, .detail = detail });
}

fn status(a: Allocator) ![]const u8 {
    const Row = struct { tool: []const u8, allowed: bool, installed: bool, path: ?[]const u8 };
    var rows: [std.enums.values(Program).len]Row = undefined;
    for (std.enums.values(Program), 0..) |p, i| {
        const bin = find(a, p);
        const allowed = listed(shim.getenv("ESTATE_TOOLS_ALLOW") orelse "", @tagName(p));
        // Where a program lives is told only for one the operator has allowed.
        rows[i] = .{ .tool = @tagName(p), .allowed = allowed, .installed = bin != null, .path = if (allowed) bin else null };
    }
    const root = resolve(a, shim.getenv("ESTATE_TOOLS_ROOT") orelse "");
    return encode(a, .{ .ok = true, .root_set = root != null, .tools = rows });
}

fn plasmaCheck(a: Allocator, args: Value) ![]const u8 {
    const path = try text(args, "path") orelse return error.BadArgs;
    const policy = try text(args, "policy");
    const argv = [_][]const u8{ "check", path, "--format", "json", "--policy", policy orelse "" };
    const outcome = try run(a, .plasma, if (policy == null) argv[0..4] else &argv, if (policy == null) &.{1} else &.{ 1, 5 });
    const r = switch (outcome) {
        .refused => |f| return failure(a, f.code, f.detail),
        .ran => |r| r,
    };
    // plasma: 0 no violation, 1 violations, anything else is a failure to check.
    if (r.exit_code > 1) return failure(a, "plasma_failed", r.stderr);
    var report = std.json.parseFromSliceLeaky(Value, a, r.stdout, .{}) catch
        return failure(a, "unreadable_report", "plasma did not write JSON, so the result is unknown.");
    const list = if (report == .object) report.object.getPtr("findings") else null;
    if (list == null or list.?.* != .array) return failure(a, "unreadable_report", "plasma wrote no list of findings, so the result is unknown.");
    const total = list.?.array.items.len;
    // A long list is cut to fit, and the answer says how many there were.
    var body = try encode(a, .{ .ok = true, .passed = r.exit_code == 0, .findings_total = total, .findings_shown = total, .report = report });
    var shown = total;
    while (body.len > MAX_REPORT and shown > 0) {
        shown /= 2;
        list.?.array.shrinkRetainingCapacity(shown);
        body = try encode(a, .{ .ok = true, .passed = r.exit_code == 0, .findings_total = total, .findings_shown = shown, .report = report });
    }
    return if (body.len > MAX_REPORT) failure(a, "output_too_large", "The report does not fit even with no findings.") else body;
}

fn harRun(a: Allocator, config: ?[]const u8, rest: []const []const u8) ![]const u8 {
    // Without --config, har answers from a built-in demo router. That answer
    // would look real, so the config is required.
    const c = config orelse return error.BadArgs;
    var argv: std.ArrayList([]const u8) = .empty;
    try argv.appendSlice(a, &.{ "--config", c });
    try argv.appendSlice(a, rest);
    return switch (try run(a, .har, argv.items, &.{1})) {
        .refused => |f| failure(a, f.code, f.detail),
        .ran => |r| if (r.exit_code == 0)
            encode(a, .{ .ok = true, .dry_run = true, .output = r.stdout[0..@min(r.stdout.len, MAX_REPORT / 6)], .truncated = r.stdout.len > MAX_REPORT / 6 })
        else
            failure(a, "har_failed", r.stderr),
    };
}

fn harRoute(a: Allocator, args: Value) ![]const u8 {
    var rest: std.ArrayList([]const u8) = .empty;
    try rest.appendSlice(a, &.{ "route", try word(try text(args, "category") orelse return error.BadArgs) });
    if (try text(args, "target")) |t| try rest.appendSlice(a, &.{ "--target", try word(t) });
    if (args.object.get("tags")) |tags| {
        if (tags != .array or tags.array.items.len > 16) return error.BadArgs;
        for (tags.array.items) |t| {
            if (t != .string) return error.BadArgs;
            try rest.appendSlice(a, &.{ "--tag", try word(t.string) });
        }
    }
    return harRun(a, try text(args, "config"), rest.items);
}

// ── Standard ABI (ADR-0005 four symbols, ADR-0006 invoke) ────────────

pub export fn boj_cartridge_init() callconv(.c) c_int {
    return 0;
}

pub export fn boj_cartridge_deinit() callconv(.c) void {}

pub export fn boj_cartridge_name() callconv(.c) [*:0]const u8 {
    return NAME;
}

pub export fn boj_cartridge_version() callconv(.c) [*:0]const u8 {
    return VERSION;
}

pub export fn boj_cartridge_invoke(
    tool_name: [*c]const u8,
    json_args: [*c]const u8,
    out_buf: [*c]u8,
    in_out_len: [*c]usize,
) callconv(.c) i32 {
    if (shim.invokeArgsNull(tool_name, out_buf, in_out_len)) return shim.RC_BAD_ARGS;
    var arena = std.heap.ArenaAllocator.init(std.heap.smp_allocator);
    defer arena.deinit();
    const a = arena.allocator();

    const raw: []const u8 = if (json_args == null) "{}" else std.mem.sliceTo(json_args, 0);
    const args = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return shim.RC_BAD_ARGS;
    if (args != .object) return shim.RC_BAD_ARGS;

    const result = if (shim.toolIs(tool_name, "estate_tools_status"))
        status(a)
    else if (shim.toolIs(tool_name, "plasma_check"))
        plasmaCheck(a, args)
    else if (shim.toolIs(tool_name, "har_route"))
        harRoute(a, args)
    else if (shim.toolIs(tool_name, "har_targets"))
        if (text(args, "config")) |c| harRun(a, c, &.{"targets"}) else |e| e
    else
        return shim.RC_UNKNOWN_TOOL;

    const body = result catch |e| switch (e) {
        error.BadArgs => failure(a, "bad_arguments", "A required argument is missing, or one has the wrong type or form.") catch return shim.RC_RUNTIME_ERROR,
        else => return shim.RC_RUNTIME_ERROR,
    };
    return shim.writeResult(out_buf, in_out_len, body);
}

// ── Tests ────────────────────────────────────────────────────────────

const testing = std.testing;

test "decide: runs only when all four facts hold, and names the first that fails" {
    for (0..16) |i| {
        const d = decide(i & 8 != 0, i & 4 != 0, i & 2 != 0, i & 1 != 0);
        try testing.expectEqual(i == 15, d == .run);
    }
    try testing.expectEqual(Decision.not_allowed, decide(false, false, false, false));
    try testing.expectEqual(Decision.no_root, decide(true, false, false, false));
    try testing.expectEqual(Decision.outside_root, decide(true, true, false, false));
    try testing.expectEqual(Decision.absent, decide(true, true, true, false));
}

test "isUnder: a sibling with the same prefix is outside" {
    try testing.expect(isUnder("/srv/a", "/srv/a"));
    try testing.expect(isUnder("/srv/a", "/srv/a/b"));
    try testing.expect(isUnder("/", "/srv"));
    try testing.expect(!isUnder("/srv/a", "/srv/ab"));
    try testing.expect(!isUnder("/srv/a", "/srv"));
}

test "listed: whole names only, and an empty list allows nothing" {
    try testing.expect(listed("plasma, har", "har"));
    try testing.expect(!listed("", "har"));
    try testing.expect(!listed("harness", "har"));
    try testing.expect(!listed("*", "har"));
}

test "word: an option or a control character is refused" {
    try testing.expectError(error.BadArgs, word("--config"));
    try testing.expectError(error.BadArgs, word("a\nb"));
    try testing.expectEqualStrings("filesystem", try word("filesystem"));
}

test "invoke: name, unknown tool, bad JSON and small buffer" {
    var buf: [1024]u8 = undefined;
    var len: usize = buf.len;
    try testing.expectEqualStrings("estate-tools-mcp", std.mem.span(boj_cartridge_name()));
    try testing.expectEqual(shim.RC_UNKNOWN_TOOL, boj_cartridge_invoke("nope", "{}", &buf, &len));
    try testing.expectEqual(shim.RC_BAD_ARGS, boj_cartridge_invoke("plasma_check", "not json", &buf, &len));
    try testing.expectEqual(shim.RC_BAD_ARGS, boj_cartridge_invoke("plasma_check", "[]", &buf, &len));
    len = 4;
    try testing.expectEqual(shim.RC_BUFFER_TOO_SMALL, boj_cartridge_invoke("estate_tools_status", "{}", &buf, &len));
    try testing.expect(len > 4);
}
