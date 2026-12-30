// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// Unit tests for dropped packages (src/packagefile.ts) without a page or a
// guest: which files are packages, what is refused before it is copied, and
// what the guest's inspection of one means.
//
//   node --test web/test/packagefile.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { appId, checkPackage, debArch, execLine, execProgram, fileTitle, libPackages, packageKind, parseInspect, windowPackages } from "../src/packagefile.ts";

/** An ELF header for `machine`, then a squashfs superblock at `at` that says it is `used` bytes long, in a file of `size`. */
function appImage({ machine = 183, at = 4096, used = 1000, size = at + used }: { machine?: number; at?: number; used?: number; size?: number } = {}): Blob {
	const b = new Uint8Array(size), v = new DataView(b.buffer);
	b.set([0x7f, 0x45, 0x4c, 0x46]);
	v.setUint16(18, machine, true);
	v.setUint32(512, 0x73717368, true); // the magic alone, as the runtime's own code has it
	if (at + 96 <= size) {
		v.setUint32(at, 0x73717368, true);
		v.setUint32(at + 12, 131072, true);
		v.setUint16(at + 22, 17, true);
		v.setUint16(at + 28, 4, true);
		v.setBigUint64(at + 40, BigInt(used), true);
	}
	return new Blob([b]);
}

test("packageKind: by the extension, in any case", () => {
	for (const n of ["a.deb", "a_1_arm64 (1).DEB"]) assert.equal(packageKind(n), "deb", n);
	for (const n of ["a.AppImage", "a.appimage", "A.Appimage"]) assert.equal(packageKind(n), "appimage", n);
	for (const n of ["a.deb.txt", "deb", "a.AppImage.zsync", "a.rpm"]) assert.equal(packageKind(n), null, n);
});

test("checkPackage: an AppImage's file system is found and its CPU read", async () => {
	assert.deepEqual(await checkPackage(appImage(), "appimage"), { kind: "appimage", arch: "aarch64", fs: "squashfs", offset: 4096 });
	assert.equal(((await checkPackage(appImage({ machine: 62 }), "appimage")) as { arch: string }).arch, "x86_64");
});

test("checkPackage: refuses what cannot be installed", async () => {
	await assert.rejects(checkPackage(new Blob(["<!DOCTYPE html>"]), "appimage"), /not an AppImage/);
	await assert.rejects(checkPackage(new Blob(["<!DOCTYPE html>"]), "deb"), /not a Debian package/);
	await assert.rejects(checkPackage(new Blob([]), "deb"), /not a Debian package/);
	await assert.rejects(checkPackage(appImage({ machine: 40 }), "appimage"), /another kind of processor/);
	await assert.rejects(checkPackage(appImage({ used: 100000, size: 50000 }), "appimage"), /incomplete/);
	await assert.rejects(checkPackage(appImage({ at: 4096, size: 2048 }), "appimage"), /can open/);
});

test("checkPackage: a .deb must have all its members", async () => {
	const member = (name: string, data: string) => `${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\`\n${data}${data.length & 1 ? "\n" : ""}`;
	const head = `!<arch>\n${member("debian-binary", "2.0\n")}${member("control.tar.xz", "abc")}`, whole = head + member("data.tar.xz", "hello");
	assert.deepEqual(await checkPackage(new Blob([whole]), "deb"), { kind: "deb" });
	assert.deepEqual(await checkPackage(new Blob([whole.slice(0, -1)]), "deb"), { kind: "deb" });
	for (const cut of [head, whole.slice(0, -3), whole.slice(0, -20), head.slice(0, 30)]) await assert.rejects(checkPackage(new Blob([cut]), "deb"), /incomplete/);
});

test("debArch: what the guest runs", () => {
	assert.deepEqual(["arm64", "all", "amd64", "i386", "armhf", "riscv64"].map(debArch), ["aarch64", "aarch64", "x86_64", "i386", null, null]);
});

test("Exec lines", () => {
	assert.equal(execLine("nvim %F"), "nvim");
	assert.equal(execLine('"/opt/My App/app" --url="%u" 100%%'), '"/opt/My App/app" --url= 100%');
	assert.deepEqual(execProgram("env A=1 /usr/bin/foo --bar %U"), { name: "foo", args: "--bar" });
	assert.deepEqual(execProgram('"/opt/My App/app" -x'), { name: "app", args: "-x" });
});

test("names and ids", () => {
	assert.equal(fileTitle("Obsidian-1.8.10-arm64.AppImage"), "Obsidian");
	assert.equal(fileTitle("l3afpad_0.8.18.1.11-4+b2_arm64 (1).deb"), "l3afpad");
	assert.equal(fileTitle("nvim-linux-arm64.appimage"), "nvim");
	assert.equal(appId("Obsidian"), "app-obsidian");
	assert.equal(appId("Éditeur / Ω"), "app-editeur");
	assert.match(appId("微信"), /^app-x[0-9a-z]+$/);
});

test("parseInspect: apps with windows, not helpers", () => {
	const r = parseInspect("has\tgtk\nbin\tfoo\nmissing\tlibGL.so.1\ndesktop\t/usr/share/applications/org.foo.desktop\nName\tFoo\nExec\tfoo %U\nicon\t/x.png\n"
		+ "desktop\t/usr/share/applications/h.desktop\nName\tHelper\nExec\th\nNoDisplay\ttrue\n");
	assert.deepEqual(r.apps.map((a) => [a.name, a.exec, a.ids, a.icon, a.terminal]), [["Foo", "foo", ["org.foo", "foo"], "/x.png", false]]);
	assert.deepEqual([r.bins, r.missing, [...r.has]], [["foo"], ["libGL.so.1"], ["gtk"]]);
});

test("what an app needs besides its own packages", () => {
	assert.deepEqual(libPackages(["libssl3.so", "libnssutil3.so", "libfoo.so.1"]), { packages: ["libnss3"], unknown: ["libfoo.so.1"] });
	const app = (has: string[], terminal = false) => ({ ...parseInspect(`desktop\t/a.desktop\nName\tA\nExec\ta\nTerminal\t${terminal}\n`), has: new Set(has) });
	assert.deepEqual(windowPackages(app([]), "deb"), ["xwayland"]);
	assert.deepEqual(windowPackages(app([], true), "deb"), []);
	assert.deepEqual(windowPackages(app(["gtk"]), "deb"), []);
	assert.deepEqual(windowPackages(app(["qt6"]), "deb"), ["qt6-wayland"]);
	assert.deepEqual(windowPackages(app(["qt6"]), "appimage"), ["xwayland"]);
	assert.deepEqual(windowPackages(app(["qt6", "qtwayland"]), "appimage"), []);
	assert.deepEqual(windowPackages(app(["sdl2", "dotnet"]), "appimage"), ["libegl1", "libgles2", "libgl1"]);
	assert.deepEqual(windowPackages(app(["sdl2", "dotnet"]), "appimage", "x86_64"), ["libegl1", "libgles2", "libgl1", "libsdl2-2.0-0"]);
	assert.deepEqual(windowPackages(app(["electron", "gtk"]), "appimage"), ["libegl1", "libgles2", "libgl1"]);
});
