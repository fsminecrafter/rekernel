// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// Package files (.deb, .AppImage) dropped on the page, without the page or
// the guest: which files are packages, what their bytes say before anything
// is copied (checkPackage()), and what the guest's inspection of an installed
// one means (parseInspect(), windowPackages()). sideload.ts installs them.
// Only types are imported, so Node can run this module as it is
// (web/test/packagefile.test.ts).

export type PackageKind = "deb" | "appimage";

/** What kind of package a file is by its name (any case; a browser's " (1)" is before the extension), or null. */
export function packageKind(name: string): PackageKind | null {
	return /\.deb$/i.test(name) ? "deb" : /\.appimage$/i.test(name) ? "appimage" : null;
}

/** The CPUs whose programs the guest runs: its own, and Intel's through box64 (.agents/x64.md). */
export type Arch = "aarch64" | "x86_64" | "i386";
/** ELF e_machine, and Debian's name. */
const ARCHS: Record<Arch, { machine: number; deb: string }> = {
	aarch64: { machine: 183, deb: "arm64" }, x86_64: { machine: 62, deb: "amd64" }, i386: { machine: 3, deb: "i386" },
};
export const machineOf = (a: Arch): number => ARCHS[a].machine;
/** A .deb's Architecture as an Arch; "all" runs anywhere; null: the guest cannot run it. */
export const debArch = (deb: string): Arch | null => (deb === "all" ? "aarch64" : (Object.keys(ARCHS) as Arch[]).find((a) => ARCHS[a].deb === deb) ?? null);
export const debArchName = (a: Arch): string => ARCHS[a].deb;

/** An AppImage's file system: the kernel mounts it at `offset` of the file. */
export interface AppImageInfo { kind: "appimage"; arch: Arch; fs: "squashfs" | "iso9660"; offset: number }
export type PackageInfo = { kind: "deb" } | AppImageInfo;

/** How much of an AppImage is searched for its squashfs (the runtime before it is under 1 MiB; some are padded). */
const SEARCH = 8 << 20;

/**
 * Look at a package file's first bytes; throws why it cannot be installed (a
 * web page saved under its name, a download cut short, another CPU's), so
 * that nothing is copied for it.
 */
export async function checkPackage(file: Blob, kind: PackageKind): Promise<PackageInfo> {
	const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
	const text = (at: number, n: number) => String.fromCharCode(...head.subarray(at, at + n));
	if (kind === "deb") {
		if (text(0, 8) !== "!<arch>\n" || text(8, 13) !== "debian-binary") throw new Error("this is not a Debian package (the download may have failed)");
		// Its members (an ar archive: a 60-byte header each, the size at 48, even offsets) are all there, the last its files.
		let at = 8, last = "";
		while (at < file.size) {
			const h = await file.slice(at, at + 60).text(), size = Number(h.slice(48, 58));
			if (h.length < 60 || !h.endsWith("`\n") || !Number.isInteger(size)) break;
			last = h;
			at += 60 + size + (size & 1);
		}
		// The last one's padding may be missing.
		if (at > file.size + 1 || !last.startsWith("data.tar")) throw new Error("the file is incomplete: download it again");
		return { kind };
	}
	if (text(0, 4) !== "\x7fELF") throw new Error("this is not an AppImage (the download may have failed)");
	const machine = head[18]! | (head[19]! << 8);
	const arch = (Object.keys(ARCHS) as Arch[]).find((a) => ARCHS[a].machine === machine);
	if (!arch) throw new Error("it was made for another kind of processor: get the ARM 64-bit (aarch64, arm64) one");
	if (text(8, 3) === "AI\x01") {
		if (String.fromCharCode(...new Uint8Array(await file.slice(0x8001, 0x8006).arrayBuffer())) === "CD001") return { kind, arch, fs: "iso9660", offset: 0 };
	}
	const buf = new Uint8Array(await file.slice(0, SEARCH).arrayBuffer());
	const v = new DataView(buf.buffer);
	for (let i = buf.indexOf(0x68, 64); i >= 0 && i + 48 <= buf.length; i = buf.indexOf(0x68, i + 1)) {
		// A squashfs superblock: "hsqs", version 4.0, a block size that matches its log.
		if (v.getUint32(i, true) !== 0x73717368 || v.getUint16(i + 28, true) !== 4 || v.getUint16(i + 30, true) !== 0) continue;
		if (v.getUint32(i + 12, true) !== 2 ** v.getUint16(i + 22, true)) continue;
		if (i + Number(v.getBigUint64(i + 40, true)) > file.size) throw new Error("the file is incomplete: download it again");
		return { kind, arch, fs: "squashfs", offset: i };
	}
	throw new Error("this is not an AppImage the system can open");
}

/** An app a package brings, from its .desktop file. */
export interface DesktopApp {
	/** The .desktop file in the guest. */
	path: string;
	name: string;
	comment: string;
	/** Its command line, as sh reads it, without the field codes (%U). */
	exec: string;
	/** It runs in a terminal. */
	terminal: boolean;
	/** The app ids its windows may set. */
	ids: string[];
	/** Its icon's file in the guest, or "". */
	icon: string;
}

/** What INSPECT_PL (sideload.ts) printed. */
export interface Inspected {
	apps: DesktopApp[];
	/** Commands it brings (their names). */
	bins: string[];
	/** Libraries its programs load that neither it nor the system has. */
	missing: string[];
	/** What its programs draw with: gtk, qt5, qt6, electron, sdl2, dotnet (its runtime), wayland (they have a Wayland side), qtwayland (it brings Qt's). */
	has: Set<string>;
	/** One of its programs of the asked CPU. */
	elf: string;
}

/** A .desktop file's Exec as an sh command line: no field codes. */
export const execLine = (exec: string): string =>
	exec.replace(/(["']?)%([a-zA-Z%])\1/g, (_, q: string, c: string) => (c === "%" ? `${q}%${q}` : "")).replace(/\s+/g, " ").trim();

/** An Exec's program: the first word that is neither `env` nor a variable. */
export function execProgram(exec: string): { name: string; args: string } {
	const words = execLine(exec).match(/(?:"(?:\\.|[^"])*"|'[^']*'|[^\s"'])+/g) ?? [];
	let i = 0;
	while (i < words.length && (words[i] === "env" || /^\w+=/.test(words[i]!))) i++;
	return { name: (words[i] ?? "").replace(/^["']|["']$/g, "").replace(/^.*\//, ""), args: words.slice(i + 1).join(" ") };
}

/** Read INSPECT_PL's output: `key<TAB>value` lines, an app's from `desktop` to the next. */
export function parseInspect(out: string): Inspected {
	const r: Inspected = { apps: [], bins: [], missing: [], has: new Set(), elf: "" };
	const raw: Record<string, string>[] = [];
	for (const line of out.split("\n")) {
		const i = line.indexOf("\t");
		if (i < 0) continue;
		const k = line.slice(0, i), v = line.slice(i + 1).trim();
		if (k === "desktop") raw.push({ path: v });
		else if (k === "bin") r.bins.push(v);
		else if (k === "missing") r.missing.push(v);
		else if (k === "has") r.has.add(v);
		else if (k === "elf") r.elf = v;
		else if (raw.length) raw[raw.length - 1]![k] ??= v;
	}
	const yes = (s?: string) => /^true$/i.test(s ?? "");
	for (const d of raw) {
		if (!d.Exec || !d.Name || (d.Type && d.Type !== "Application") || yes(d.NoDisplay) || yes(d.Hidden)) continue;
		const base = d.path!.replace(/^.*\//, "").replace(/\.desktop$/, "");
		const ids = [...new Set([d.StartupWMClass ?? "", base, execProgram(d.Exec).name].filter((x) => /^[\w.+-]{2,128}$/.test(x) && !/^(sh|bash|env|python3?|java|AppRun)$/.test(x)))];
		r.apps.push({ path: d.path!, name: d.Name, comment: d.Comment ?? "", exec: execLine(d.Exec), terminal: yes(d.Terminal), ids, icon: d.icon ?? "" });
	}
	return r;
}

/** An app's id in the launcher: "app-" and its name's letters (no built-in app's starts so). */
export function appId(name: string): string {
	const s = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
	if (s) return `app-${s}`;
	let h = 5381;
	for (const c of name) h = (h * 33 + c.codePointAt(0)!) >>> 0;
	return `app-x${h.toString(36)}`;
}

/** A readable name from a package file's: "Foo_Bar-1.2.3-arm64.AppImage" is "Foo Bar". */
export function fileTitle(name: string): string {
	const s = name.replace(/\.(deb|appimage)$/i, "").replace(/\s*\(\d+\)$/, "");
	const t = s.replace(/[-_. ]+(v?\d[\w.+~]*|linux|aarch64|arm64|x86[-_]64|amd64|i386|x64)([-_. ].*)?$/i, "").replace(/_/g, " ").trim();
	return t || s || name;
}

/**
 * The packages of a Debian (trixie, arm64) system that a library comes from:
 * what an AppImage expects its system to have (its makers leave out what
 * every desktop has; this image is no desktop). Checked against trixie's
 * Contents-arm64, 2026-12-30.
 */
const LIBS = `
libgl1 libGL.so.1|libglx0 libGLX.so.0|libopengl0 libOpenGL.so.0|libegl1 libEGL.so.1|libgles2 libGLESv2.so.2|libglu1-mesa libGLU.so.1
libgbm1 libgbm.so.1|libdrm2 libdrm.so.2|libvulkan1 libvulkan.so.1|libva2 libva.so.2|libva-drm2 libva-drm.so.2|libva-x11-2 libva-x11.so.2|libvdpau1 libvdpau.so.1
libwayland-client0 libwayland-client.so.0|libwayland-cursor0 libwayland-cursor.so.0|libwayland-egl1 libwayland-egl.so.1|libwayland-server0 libwayland-server.so.0
libxkbcommon0 libxkbcommon.so.0|libxkbcommon-x11-0 libxkbcommon-x11.so.0|libdecor-0-0 libdecor-0.so.0
libx11-6 libX11.so.6|libx11-xcb1 libX11-xcb.so.1|libxext6 libXext.so.6|libxrender1 libXrender.so.1|libxi6 libXi.so.6|libxtst6 libXtst.so.6|libxrandr2 libXrandr.so.2
libxcursor1 libXcursor.so.1|libxfixes3 libXfixes.so.3|libxdamage1 libXdamage.so.1|libxcomposite1 libXcomposite.so.1|libxinerama1 libXinerama.so.1|libxss1 libXss.so.1
libxft2 libXft.so.2|libxt6t64 libXt.so.6|libxmu6 libXmu.so.6|libxpm4 libXpm.so.4|libxaw7 libXaw.so.7|libxau6 libXau.so.6|libxdmcp6 libXdmcp.so.6|libxxf86vm1 libXxf86vm.so.1
libxv1 libXv.so.1|libxshmfence1 libxshmfence.so.1|libsm6 libSM.so.6|libice6 libICE.so.6|libxcb1 libxcb.so.1|libxcb-shm0 libxcb-shm.so.0|libxcb-render0 libxcb-render.so.0
libxcb-dri2-0 libxcb-dri2.so.0|libxcb-dri3-0 libxcb-dri3.so.0|libxcb-present0 libxcb-present.so.0|libxcb-sync1 libxcb-sync.so.1|libxcb-xfixes0 libxcb-xfixes.so.0
libxcb-shape0 libxcb-shape.so.0|libxcb-randr0 libxcb-randr.so.0|libxcb-image0 libxcb-image.so.0|libxcb-keysyms1 libxcb-keysyms.so.1|libxcb-icccm4 libxcb-icccm.so.4
libxcb-util1 libxcb-util.so.1|libxcb-render-util0 libxcb-render-util.so.0|libxcb-xinerama0 libxcb-xinerama.so.0|libxcb-xkb1 libxcb-xkb.so.1|libxcb-cursor0 libxcb-cursor.so.0
libxcb-glx0 libxcb-glx.so.0|libxcb-xinput0 libxcb-xinput.so.0
libgtk-3-0t64 libgtk-3.so.0 libgdk-3.so.0|libgtk-4-1 libgtk-4.so.1|libadwaita-1-0 libadwaita-1.so.0|libgtk2.0-0t64 libgtk-x11-2.0.so.0 libgdk-x11-2.0.so.0
libgdk-pixbuf-2.0-0 libgdk_pixbuf-2.0.so.0|libglib2.0-0t64 libglib-2.0.so.0 libgobject-2.0.so.0 libgio-2.0.so.0 libgmodule-2.0.so.0 libgthread-2.0.so.0
libcairo2 libcairo.so.2|libcairo-gobject2 libcairo-gobject.so.2|libpango-1.0-0 libpango-1.0.so.0|libpangocairo-1.0-0 libpangocairo-1.0.so.0|libpangoft2-1.0-0 libpangoft2-1.0.so.0
libpangoxft-1.0-0 libpangoxft-1.0.so.0|libatk1.0-0t64 libatk-1.0.so.0|libatk-bridge2.0-0t64 libatk-bridge-2.0.so.0|libatspi2.0-0t64 libatspi.so.0|libepoxy0 libepoxy.so.0
libharfbuzz0b libharfbuzz.so.0|libfribidi0 libfribidi.so.0|libthai0 libthai.so.0|libpixman-1-0 libpixman-1.so.0|libwebkit2gtk-4.1-0 libwebkit2gtk-4.1.so.0
libjavascriptcoregtk-4.1-0 libjavascriptcoregtk-4.1.so.0|libsoup-3.0-0 libsoup-3.0.so.0|libsoup-2.4-1 libsoup-2.4.so.1|libsecret-1-0 libsecret-1.so.0|libnotify4 libnotify.so.4
libayatana-appindicator3-1 libayatana-appindicator3.so.1|libgudev-1.0-0 libgudev-1.0.so.0|libjson-glib-1.0-0 libjson-glib-1.0.so.0|librsvg2-2 librsvg-2.so.2
libfontconfig1 libfontconfig.so.1|libfreetype6 libfreetype.so.6|libpng16-16t64 libpng16.so.16|libjpeg62-turbo libjpeg.so.62|libtiff6 libtiff.so.6|libwebp7 libwebp.so.7
libgif7 libgif.so.7|libexpat1 libexpat.so.1|libxml2 libxml2.so.2|libxslt1.1 libxslt.so.1|liblcms2-2 liblcms2.so.2
libnss3 libnss3.so libnssutil3.so libsmime3.so libssl3.so|libnspr4 libnspr4.so libplc4.so libplds4.so|libcups2t64 libcups.so.2|libdbus-1-3 libdbus-1.so.3
libdbus-glib-1-2 libdbus-glib-1.so.2|libusb-1.0-0 libusb-1.0.so.0|libudev1 libudev.so.1|libpci3 libpci.so.3|libcurl4t64 libcurl.so.4|libssl3t64 libssl.so.3 libcrypto.so.3
libgnutls30t64 libgnutls.so.30|libkrb5-3 libkrb5.so.3|libgssapi-krb5-2 libgssapi_krb5.so.2|libcom-err2 libcom_err.so.2|libgpg-error0 libgpg-error.so.0|libgcrypt20 libgcrypt.so.20
libuuid1 libuuid.so.1|zlib1g libz.so.1|libbz2-1.0 libbz2.so.1.0|liblzma5 liblzma.so.5|libzstd1 libzstd.so.1|liblz4-1 liblz4.so.1|libffi8 libffi.so.8|libsqlite3-0 libsqlite3.so.0
libncurses6 libncurses.so.6|libtinfo6 libtinfo.so.6|libreadline8t64 libreadline.so.8|libgomp1 libgomp.so.1|libatomic1 libatomic.so.1|libcrypt1 libcrypt.so.1|libfuse2t64 libfuse.so.2
libasound2t64 libasound.so.2|libpulse0 libpulse.so.0 libpulse-simple.so.0|libpulse-mainloop-glib0 libpulse-mainloop-glib.so.0|libjack-jackd2-0 libjack.so.0
libpipewire-0.3-0t64 libpipewire-0.3.so.0|libopenal1 libopenal.so.1|libsndfile1 libsndfile.so.1|libportaudio2 libportaudio.so.2|libsdl2-2.0-0 libSDL2-2.0.so.0
libsdl3-0 libSDL3.so.0|libsdl2-image-2.0-0 libSDL2_image-2.0.so.0|libsdl2-mixer-2.0-0 libSDL2_mixer-2.0.so.0|libsdl2-ttf-2.0-0 libSDL2_ttf-2.0.so.0|libglfw3 libglfw.so.3
libgstreamer1.0-0 libgstreamer-1.0.so.0 libgstbase-1.0.so.0|libgstreamer-plugins-base1.0-0 libgstvideo-1.0.so.0 libgstapp-1.0.so.0|libmpv2 libmpv.so.2
libavcodec61 libavcodec.so.61|libavformat61 libavformat.so.61|libavutil59 libavutil.so.59|libswscale8 libswscale.so.8|libvorbis0a libvorbis.so.0|libvorbisfile3 libvorbisfile.so.3
libogg0 libogg.so.0|libopus0 libopus.so.0|libflac14 libFLAC.so.14|libmpg123-0t64 libmpg123.so.0
libqt5core5t64 libQt5Core.so.5|libqt5gui5t64 libQt5Gui.so.5|libqt5widgets5t64 libQt5Widgets.so.5|libqt6core6t64 libQt6Core.so.6|libqt6gui6 libQt6Gui.so.6|libqt6widgets6 libQt6Widgets.so.6`;
const LIB_PACKAGE = new Map(LIBS.trim().split(/[|\n]/).flatMap((e) => { const [pkg, ...so] = e.split(" "); return so.map((s) => [s, pkg!] as const); }));

/** Debian's packages for these libraries, and the libraries none is known for. */
export function libPackages(sonames: readonly string[]): { packages: string[]; unknown: string[] } {
	const packages = new Set<string>(), unknown: string[] = [];
	for (const s of sonames) {
		const p = LIB_PACKAGE.get(s);
		if (p) packages.add(p);
		else unknown.push(s);
	}
	return { packages: [...packages], unknown };
}

/**
 * What an app with windows needs besides its own packages to show them on
 * the page: Qt's Wayland side, or, for a program that knows only X (or that
 * nothing is known of), Xwayland; for Electron and SDL, GL. GTK 3 and 4, Electron
 * and SDL draw on Wayland as they are.
 */
export function windowPackages(i: Inspected, kind: PackageKind, arch: Arch = "aarch64"): string[] {
	if (!i.apps.some((a) => !a.terminal)) return [];
	const qt = [...(i.has.has("qt5") ? ["qtwayland5"] : []), ...(i.has.has("qt6") ? ["qt6-wayland"] : [])];
	// A package's Qt is the system's; an AppImage's own takes only the plugins it brings.
	if (qt.length && kind === "deb") return qt;
	if (qt.length && !i.has.has("qtwayland")) return ["xwayland"];
	// Electron loads the system's GL by name; without it its windows may never come.
	if (i.has.has("electron")) return ["libegl1", "libgles2", "libgl1"];
	// SDL loads GL by name too; for an Intel program box64 puts the system's SDL in place of the one it brings.
	if (i.has.has("sdl2")) return ["libegl1", "libgles2", "libgl1", ...(arch === "aarch64" ? [] : ["libsdl2-2.0-0"])];
	return ["gtk", "wayland", "qtwayland"].some((x) => i.has.has(x)) ? [] : ["xwayland"];
}
