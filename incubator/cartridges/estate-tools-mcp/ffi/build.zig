// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const ffi_mod = b.addModule("estate_tools_mcp", .{
        .root_source_file = b.path("estate_tools_ffi.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });

    const lib = b.addLibrary(.{ .name = "estate_tools_mcp", .root_module = ffi_mod, .linkage = .dynamic });
    b.installArtifact(lib);

    const tests = b.addTest(.{ .root_module = ffi_mod });
    const test_step = b.step("test", "Run FFI tests");
    test_step.dependOn(&b.addRunArtifact(tests).step);
}
