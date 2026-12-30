// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// Apps installed from a file of the host: a .deb or an .AppImage dropped on
// the page (drop.ts) or picked in the Transfers applet. A module of its own
// chunk, loaded when one is, and once the guest runs (loadInstalled()).
//
// installPackages(files) opens an installer window per app (installer.ts)
// and then starts the app:
// 1. the file's first bytes are checked here (packagefile.ts), so a broken
//    download or another processor's app fails before anything is copied;
// 2. it is copied into ~/.apps/.incoming/ (upload.ts), which goes afterwards;
// 3. a .deb is installed with apt, which fetches what it depends on
//    (launcher.ts aptInstall(); several dropped together are one install, so
//    they may depend on each other). An .AppImage is mounted: the kernel
//    reads its squashfs at its offset, so its runtime and FUSE are not
//    needed, nor is anything unpacked. One whose files the guest's user
//    cannot read is copied out instead;
// 4. INSPECT_PL reads what it brings: its .desktop files, its icon, and the
//    libraries its programs load. For an AppImage the libraries the system
//    lacks are installed, and for either what it needs to show windows here
//    (packagefile.ts windowPackages()). A failure of these is only logged:
//    the app may do without (but an Intel app not without its translator);
// 5. the app is written down in ~/.apps/<id>/ (installed.json; `probe`: a
//    path that is there while the app is; its icon), its AppImage moved to
//    ~/Applications, and it appears in the launcher's Installed folder
//    (apps/installed.ts). The guest's disk is the only record: another
//    distro, or a fresh disk, has its own apps.
// A package without a .desktop file (a command, a library) gets no tile: a
// toast names its commands.
//
// An installed app is a launcher app like the others (definition()): it runs
// as the user. An AppImage is mounted under /run/kw-appimage/ when it is
// first opened after a boot. Dropping a newer version replaces the old one;
// uninstall() (the app's menu) removes it.
// x86 apps run through box64 (.agents/x64.md), which their install brings.
import { createElement } from "react";
import { INSTALLED, setInstalled } from "./apps/installed.ts";
import type { AppIcon, AppMeta, TerminalApp } from "./apps/types.ts";
import { Installer } from "./components/Installer.tsx";
import { fmtMiB } from "./format.ts";
import { runInstall, type InstallCtl } from "./installer.ts";
import { KW } from "./kw.ts";
import { appTerminal, aptInstall, guestDistro, launch, q, runInstallScript } from "./launcher.ts";
import {
	appId, checkPackage, debArch, debArchName, execProgram, fileTitle, libPackages, machineOf, packageKind, parseInspect, windowPackages,
	type AppImageInfo, type Arch, type DesktopApp, type Inspected, type PackageKind,
} from "./packagefile.ts";
import type { KernelHandle } from "./sdk.ts";
import { execAsRoot, SUDO_SH } from "./sudo.ts";
import { guestName, uploadFile } from "./upload.ts";

/** ~/.apps/<id>/installed.json. */
interface Record1 {
	v: 1;
	id: string;
	kind: PackageKind;
	title: string;
	desc: string;
	/** A .deb's package. */
	pkg?: string;
	/** It is an Electron app (NO_GPU). */
	electron?: true;
	/** It brings .NET, which ends at its start without ICU: it then runs without cultures. */
	dotnet?: true;
	/** What runs it: a .deb's command line, an AppImage's arguments. */
	exec: string;
	/** An AppImage: its file under ~/Applications and how it is mounted; `image`: copied out to ~/.apps/<id>/image instead. */
	file?: string;
	fs?: AppImageInfo["fs"];
	offset?: number;
	image?: boolean;
	terminal: boolean;
	ids: string[];
	arch: Arch;
}

/** The largest icon taken (bytes). */
const ICON_MAX = 1 << 20;
const COLORS: [string, string] = ["#f4f4f5", "#a1a1aa"];
/** While it is installed and until its icon is known: a box. */
const BOX: AppIcon = { svg: '<path d="M12 1.8 21.5 6.6 12 11.4 2.5 6.6Z"/><path opacity=".75" d="M2 8.3l9.2 4.7v9.4L2 17.6Z"/><path opacity=".55" d="M22 8.3 12.8 13v9.4l9.2-4.8Z"/>' };
const BOX_COLORS: [string, string] = ["#14b8a6", "#134e4a"];
const RUN = "/run/kw-appimage";

// ---- in the guest ----------------------------------------------------------------

// perl INSPECT deb MACHINE PACKAGE... | dir MACHINE ROOT: what packagefile.ts parseInspect() reads. perl-base's modules only.
const INSPECT_PL = String.raw`use strict; no warnings;
my ($mode, $machine, @args) = @ARGV;
my (@files, %have, %need, %has, @desktop, @bins, $elf, @exe);
sub out { my ($k, $v) = @_; $v =~ s/[\t\r\n]+/ /g; print "$k\t$v\n" }
if ($mode eq "deb") {
	for my $p (@args) {
		open(my $l, "-|", "dpkg", "-L", $p) or next;
		while (<$l>) { chomp; push @files, $_ if -f $_ }
		open($l, "-|", "dpkg-query", "-W", "-f=\x24{Depends} \x24{Recommends}", $p) or next;
		my $d = join "", <$l>;
		$has{gtk} = 1 if $d =~ /gir1\.2-gtk-[34]|libgtk-[34]|gir1\.2-webkit/;
		$has{qt5} = 1 if $d =~ /python3-pyqt5|python3-pyside2|libqt5gui/;
		$has{qt6} = 1 if $d =~ /python3-pyqt6|python3-pyside6|libqt6gui/;
	}
} else {
	my @dirs = ($args[0]);
	while (defined(my $d = shift @dirs)) {
		opendir(my $h, $d) or next;
		for my $e (readdir $h) {
			next if $e eq "." or $e eq "..";
			my $f = "$d/$e";
			$have{$e} = 1;
			if (-d $f && !-l $f) { push @dirs, $f } elsif (-f _ && !-l $f) { push @files, $f }
		}
	}
	# Its app is the .desktop file at its top (a link, as a rule).
	opendir(my $h, $args[0]);
	@desktop = grep { -f $_ } map { "$args[0]/$_" } sort grep { /\.desktop$/ } readdir $h;
	splice(@desktop, 1);
}
my $x = $machine == 183 ? "aarch64-linux-gnu" : "";
# The libraries an ELF file asks for (DT_NEEDED), or nothing when it is no program of this CPU.
sub needed {
	my $f = shift; my $b;
	open(my $h, "<:raw", $f) or return;
	read($h, $b, 64) == 64 && substr($b, 0, 4) eq "\x7fELF" && ord(substr($b, 5, 1)) == 1 or return;
	return unless unpack("v", substr($b, 18, 2)) == $machine;
	my $w = ord(substr($b, 4, 1)) == 2;
	my ($off, $sz, $n) = $w ? (unpack("Q<", substr($b, 32, 8)), unpack("vv", substr($b, 54, 4))) : (unpack("V", substr($b, 28, 4)), unpack("vv", substr($b, 42, 4)));
	seek($h, $off, 0); read($h, my $ph, $sz * $n);
	my (@load, @dyn, $interp);
	for my $i (0 .. $n - 1) {
		my $p = substr($ph, $i * $sz, $sz);
		my ($t, $o, $v, $l) = $w ? (unpack("V", $p), unpack("x8Q<Q<x8Q<", $p)) : (unpack("VVVx4V", $p));
		push @load, [$v, $o, $l] if $t == 1;
		@dyn = ($o, $l) if $t == 2;
		$interp = 1 if $t == 3;
	}
	return { exe => 1, so => [] } unless @dyn;
	seek($h, $dyn[0], 0); read($h, my $d, $dyn[1]);
	my @d = unpack($w ? "(q<Q<)*" : "(l<V)*", $d);
	my ($str, @n);
	while (@d) { my ($t, $v) = splice(@d, 0, 2); last if !$t; $str = $v if $t == 5; push @n, $v if $t == 1 }
	my ($s) = grep { $str >= $$_[0] && $str < $$_[0] + $$_[2] } @load or return;
	my @so;
	for my $v (@n) { seek($h, $str - $$s[0] + $$s[1] + $v, 0); read($h, my $z, 256); push @so, unpack("Z*", $z) }
	return { exe => $interp, so => \@so };
}
for my $f (@files) {
	(my $e = $f) =~ s!.*/!!;
	push @desktop, $f if $mode eq "deb" && $f =~ m!^/usr/(local/)?share/applications/[^/]+\.desktop$!;
	push @bins, $e if $mode eq "deb" && $f =~ m!^/(usr/)?(local/)?(bin|games)/[^/]+$! && -x $f;
	$has{electron} = 1 if $e eq "app.asar" || $e eq "chrome_100_percent.pak";
	$has{dotnet} = 1 if $e eq "libcoreclr.so";
	$has{sdl2} = 1 if $e =~ /^libSDL2-2\.0\.so/;
	$has{qtwayland} = 1 if $e =~ /^libqwayland/;
	$has{wayland} = 1 if $e =~ /^libwayland-client\.so/;
	next unless -s $f > 64;
	my $n = needed($f) or next;
	if ($$n{exe}) { $elf ||= $f; push @exe, $f if $e !~ /\.so/ }
	$need{$_} = 1 for @{$$n{so}};
}
# Libraries a program loads by name when it runs (winit, SDL, GLFW): only those of the display, sound and devices.
for my $f (@exe) {
	next if -s $f > 400 << 20;
	open(my $h, "<:raw", $f) or next;
	my $t = "";
	while (read($h, my $b, 4 << 20)) {
		$t .= $b;
		for (my $i = 0; ($i = index($t, ".so.", $i)) >= 0; $i += 4) {
			next unless substr($t, $i > 40 ? $i - 40 : 0, 48) =~ /\0(lib(?:wayland-(?:client|cursor|egl)|xkbcommon(?:-x11)?|EGL|GL|vulkan|asound|X11|Xcursor|Xi|Xrandr|Xinerama|Xext|fontconfig|udev|gtk-[34])\.so\.\d+)\0/;
			next if $has{electron} && $1 !~ /asound|udev/;
			$need{$1} = 1;
		}
		$t = substr($t, -64);
	}
}
for (keys %need) {
	$has{wayland} = 1 if /^lib(wayland-client|SDL2-2\.0|SDL3|glfw)\.so/;
	$has{gtk} = 1 if /^libgtk-[34]\.so/;
	$has{qt5} = 1 if /^libQt5Gui\.so/;
	$has{qt6} = 1 if /^libQt6Gui\.so/;
}
for my $s ($mode eq "deb" ? () : sort keys %need) {
	next if $have{$s} || $s =~ m!^ld-|/|^linux-|^lib(c|m|dl|rt|pthread|resolv|util|nsl)\.so|musl!;
	next if grep { -e "$_/$s" } "/usr/lib/aarch64-linux-gnu", "/lib/aarch64-linux-gnu", "/usr/lib", "/usr/local/lib", "/usr/lib/x86_64-linux-gnu";
	out("missing", $s);
}
# An Icon= as a file the page can show: PNG or SVG, the best size.
sub icon {
	my $n = shift; my $root = $mode eq "deb" ? "" : $args[0];
	my @c = $n =~ m!^/! ? ($mode eq "deb" ? $n : "$root$n") : ();
	$n =~ s!.*/!!; (my $b = $n) =~ s/\.(png|svg|xpm)$//;
	for my $sh ("$root/usr/share", "$root/usr/local/share") {
		for my $s ("256x256", "128x128", "scalable", "512x512", "192x192", "96x96", "64x64", "48x48", "32x32", "1024x1024") { push @c, map { "$sh/icons/hicolor/$s/apps/$b.$_" } "png", "svg" }
		push @c, map { "$sh/pixmaps/$_" } "$b.png", "$b.svg", $n;
	}
	push @c, "$root/$b.png", "$root/$b.svg", "$root/.DirIcon" if $mode ne "deb";
	for my $f (@c) {
		next unless -f $f && -s $f && -s $f <= ` + ICON_MAX + String.raw`;
		open(my $h, "<:raw", $f) or next; read($h, my $m, 1024);
		return $f if $m =~ /^\x89PNG/ || $m =~ /<svg|<\?xml/;
	}
	return "";
}
out("has", $_) for sort keys %has;
out("bin", $_) for @bins;
out("elf", $elf) if $elf;
for my $f (@desktop) {
	open(my $h, "<", $f) or next;
	my ($in, %d);
	while (<$h>) {
		if (/^\s*\[(.*)\]/) { last if $in; $in = $1 eq "Desktop Entry"; next }
		$d{$1} //= $2 if $in && /^(Name|Comment|Exec|Icon|Terminal|NoDisplay|Hidden|Type|StartupWMClass)\s*=\s*(.*?)\s*$/;
	}
	out("desktop", $f); out($_, $d{$_}) for sort keys %d;
	out("icon", icon($d{Icon}));
}
`;

// Mounts the AppImage $1 on $2 (file system $3 at offset $4), as root; prints "copy" when the user (uid $5) cannot read all of it.
const MOUNT_SH = `set -e
mkdir -p "$2"
mountpoint -q "$2" || mount -t "$3" -o "loop,ro,nosuid,nodev,offset=$4" "$1" "$2"
[ -e "$2/AppRun" ] || { umount "$2"; echo "it has no AppRun: this is not an AppImage" >&2; exit 1; }
u=$(getent passwd "$5" | cut -d: -f1)
[ -z "$(setpriv --reuid "$5" --clear-groups find "$2" \\( -type d ! -executable -o -type f ! -readable -o -path "$2/AppRun" -type f ! -executable \\) -print -quit 2>&1)" ] || echo copy`;

// The apps written down (step 5 at the top) whose probe is there: a line "app JSON" each, then its icon's, "icon BASE64".
const LIST_SH = `cd ~/.apps 2>/dev/null || exit 0
for d in app-*/; do
	d=\${d%/}
	[ -f "$d/installed.json" ] && [ -e "$(cat "$d/probe" 2>/dev/null)" ] || continue
	printf 'app '; tr -d '\\n' <"$d/installed.json"; echo
	[ -s "$d/icon" ] && { printf 'icon '; base64 -w0 "$d/icon"; echo; }
done
exit 0`;

// Writes app $1 down: $2 its JSON, $3 its probe, $4 its icon's file or ""; an AppImage's: $5 the copied file, $6 its place, $7 the mount to copy out or "".
const KEEP_SH = `set -e
d=$HOME/.apps/$1
mkdir -p "$d"
rm -f "$d/icon"
[ -z "$4" ] || cp -L -- "$4" "$d/icon"
if [ -n "$6" ]; then
	old=$(cat "$d/probe" 2>/dev/null || true)
	mkdir -p "$HOME/Applications"
	case "$old" in "$HOME/Applications/"*) [ "$old" = "$6" ] || rm -f -- "$old" ;; esac
	chmod 755 "$5"
	mv -f -- "$5" "$6"
	rm -rf "$d/image"
fi
printf '%s' "$3" >"$d/probe"
printf '%s\\n' "$2" >"$d/installed.json"`;

const err = (r: { stderr: string; stdout: string; exitCode: number | null }) => (r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.exitCode}`;

async function sh(vm: KernelHandle, script: string, args: string[] = [], signal?: AbortSignal): Promise<string> {
	const r = await vm.exec("/bin/sh", ["-c", script, "sh", ...args], { signal });
	if (r.exitCode !== 0) throw new Error(err(r));
	return r.stdout;
}
async function root(vm: KernelHandle, script: string, args: string[] = []): Promise<string> {
	const r = await execAsRoot(vm, script, args);
	if (r.exitCode !== 0) throw new Error(err(r));
	return r.stdout;
}
async function inspect(vm: KernelHandle, mode: "deb" | "dir", arch: Arch, args: string[]): Promise<Inspected> {
	const r = await vm.exec("perl", ["-", mode, String(machineOf(arch)), ...args], { input: INSPECT_PL });
	if (r.exitCode !== 0) throw new Error(`looking into it failed: ${err(r)}`);
	return parseInspect(r.stdout);
}

// ---- what is installed -------------------------------------------------------------

let icons: string[] = [];

/** An icon's bytes as a blob: URL in an <img> (untrusted: an SVG there runs nothing), or undefined when it is neither PNG nor SVG. */
function iconUrl(b64: string): string | undefined {
	const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
	const png = bytes[0] === 0x89 && bytes[1] === 0x50;
	if (!png && !/<svg[\s>]/.test(new TextDecoder().decode(bytes.subarray(0, 4096)))) return undefined;
	const url = URL.createObjectURL(new Blob([bytes], { type: png ? "image/png" : "image/svg+xml" }));
	icons.push(url);
	return url;
}

const records = new Map<string, Record1>();

/** An Electron app's flag where the guest has no GPU (looked up when it starts): it would try one three times, and its window may not come. */
const NO_GPU = "$([ -c /dev/dri/renderD128 ] || echo --disable-gpu)";

/** The launcher app of an installed one. */
function definition(r: Record1, icon?: string): TerminalApp {
	const image = r.kind === "appimage";
	const exec = [r.exec, ...(r.electron ? [NO_GPU] : [])].filter(Boolean).join(" ");
	const m = r.image ? `$HOME/.apps/${r.id}/image` : `${RUN}/${r.id}`;
	return {
		id: r.id, title: r.title, desc: r.desc || `${r.title}, installed from ${image ? "an AppImage" : `a .deb (${r.pkg})`}`,
		icon: icon ? { src: icon } : undefined, colors: icon ? COLORS : BOX_COLORS,
		needs: r.terminal ? undefined : { wayland: true },
		terminal: r.terminal ? "window" : undefined,
		packages: { debian: [] },
		waylandIds: r.ids,
		...(image ? {
			files: { "app.sh": { mode: 0o755, content: `#!/bin/sh
# ${r.title}, from an AppImage dropped on the rekernel page: mounted (by the
# kernel, no FUSE) when it is first opened after a boot.
f=$HOME/Applications/${q(r.file!)}
m=${m}
${r.image ? "" : `if ! [ -e "$m/AppRun" ]; then
	sudo sh -c 'mkdir -p "$2" && mount -t ${r.fs} -o loop,ro,nosuid,nodev,offset=${r.offset} "$1" "$2"' sh "$f" "$m" || exit 1
fi
`}${r.dotnet ? "export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT-1}\n" : ""}export APPIMAGE="$f" APPDIR="$m" ARGV0="$f" OWD="$PWD"
cd "$HOME"
exec "$m/AppRun" ${exec}${exec ? " " : ""}"$@"
` } },
			commands: ["./app.sh"],
		} : { commands: [`cd && ${exec}`] }),
	};
}

/** Read what is installed from the guest into the launcher (once the guest runs, and after each change). */
export async function loadInstalled(vm: KernelHandle): Promise<void> {
	if (guestDistro() !== "debian") return;
	const out = await sh(vm, LIST_SH);
	const old = icons;
	icons = [];
	records.clear();
	const defs: TerminalApp[] = [], lines = out.split("\n");
	for (const [i, l] of lines.entries()) {
		if (!l.startsWith("app ")) continue;
		let r: Record1;
		try { r = JSON.parse(l.slice(4)) as Record1; } catch { continue; }
		if (r.v !== 1 || !/^app-[a-z0-9-]+$/.test(r.id) || typeof r.title !== "string" || typeof r.exec !== "string" || !Array.isArray(r.ids) || records.has(r.id)) continue;
		records.set(r.id, r);
		const next = lines[i + 1] ?? "";
		defs.push(definition(r, next.startsWith("icon ") ? iconUrl(next.slice(5)) : undefined));
	}
	setInstalled(defs.sort((a, b) => a.title.localeCompare(b.title)));
	setTimeout(() => old.forEach((u) => URL.revokeObjectURL(u)), 1000); // once the new ones are drawn
}

// ---- installing ----------------------------------------------------------------------

/** What an install made: its launcher apps, or the commands it brought. */
interface Made { ids: string[]; bins: string[]; title: string; /** The app to open, when it is clear which. */ main?: string }

const stripTitle = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 60);

/** The record of a package's app. */
const record = (kind: PackageKind, id: string, a: Pick<DesktopApp, "name" | "comment" | "terminal" | "ids">, exec: string, arch: Arch, more: Partial<Record1>): Record1 =>
	({ v: 1, id, kind, title: stripTitle(a.name), desc: stripTitle(a.comment), exec, terminal: a.terminal, ids: a.ids, arch, ...more });

const keep = (vm: KernelHandle, r: Record1, probe: string, icon: string, from = "", to = "") =>
	sh(vm, KEEP_SH, [r.id, JSON.stringify(r), probe, icon, from, to]);

/** Copy `file` into the guest's `dir`, its share of the bar being stage `stage`. */
function copyIn(vm: KernelHandle, ctl: InstallCtl, file: File, dir: string, stage: string): Promise<string> {
	ctl.stage(stage, 0);
	return uploadFile(vm, file, {
		dir, signal: ctl.signal,
		onBytes: (n) => { ctl.stage(stage, file.size ? n / file.size : 1); ctl.step(`Copying ${fmtMiB(n).replace(/ MiB$/, "")} of ${fmtMiB(file.size)}…`); },
	});
}

/** Packages an app needs besides its own (step 4 at the top); a failure is only logged. */
async function extras(vm: KernelHandle, ctl: InstallCtl, packages: string[], elf: string, arch: Arch): Promise<void> {
	const emu = arch !== "aarch64" && elf;
	if (!packages.length && !emu) { ctl.stage("extras", 1); return; }
	ctl.stage("extras", null);
	ctl.step(emu ? "Setting up the Intel translator…" : "Installing what it needs to run…");
	const script = `set -e
${SUDO_SH}
${packages.length ? `[ "$(dpkg-query -W -f='\${db:Status-Status}\\n' ${packages.map(q).join(" ")} 2>/dev/null | grep -cx installed)" = ${packages.length} ] || {\n${aptInstall(packages.map(q).join(" "), `$SUDO apt-get install ${packages.join(" ")}`)}}\n` : ""}${emu ? `$SUDO /usr/local/libexec/kw-binfmt --kw-install ${q(elf)}\ncommand -v box64 >/dev/null\n` : ""}`;
	try {
		await runInstallScript(vm, ctl, "extras", ["-lc", script]);
	} catch (e) {
		ctl.signal.throwIfAborted();
		// Without the translator nothing of it runs.
		if (emu && (await vm.exec("/bin/sh", ["-c", "command -v box64"])).exitCode !== 0)
			throw new Error("it is an Intel app, and its translator (box64) could not be downloaded: check the internet connection (Settings, Network), or get its ARM 64-bit version");
		ctl.log(`[installer] ${(e as Error).message}; ${packages.join(" ")}${emu ? " box64" : ""} not installed: the app may not start`);
	}
}

const noteArch = (ctl: InstallCtl, arch: Arch) => {
	if (arch !== "aarch64") ctl.log("[installer] made for Intel processors: it runs through a translator (box64), slowly, and may not work. An ARM 64-bit (aarch64, arm64) version runs better.");
};

async function installDebs(vm: KernelHandle, files: File[], ctl: InstallCtl, dir: string): Promise<Made> {
	ctl.plan([...files.map((f, i): [string, number] => [`copy${i}`, 20 * (f.size / files.reduce((n, x) => n + x.size, 1))]), ["packages", 60], ["extras", 20]]);
	const paths: string[] = [], names: string[] = [];
	let arch: Arch = "aarch64";
	for (const [i, f] of files.entries()) {
		const path = await copyIn(vm, ctl, f, dir, `copy${i}`);
		const r = await vm.exec("dpkg-deb", ["-f", path, "Package", "Architecture"]);
		const field = (k: string) => new RegExp(`^${k}: *(\\S+)`, "m").exec(r.stdout)?.[1];
		const pkg = field("Package"), a = field("Architecture");
		if (r.exitCode !== 0 || !pkg || !a) throw new Error(`${f.name}: the file is damaged or incomplete: download it again`);
		const on = debArch(a);
		if (!on) throw new Error(`${f.name}: made for ${a} processors: get the arm64 one`);
		if (on !== "aarch64") arch = on;
		paths.push(path);
		names.push(a === "all" ? pkg : `${pkg}:${a}`);
	}
	noteArch(ctl, arch);
	ctl.stage("packages", null);
	ctl.step("Installing…");
	const deb = debArchName(arch);
	const foreign = arch === "aarch64" ? "" : `dpkg --print-foreign-architectures | grep -qx ${deb} || $SUDO dpkg --add-architecture ${deb}
ls /var/lib/apt/lists/*_binary-${deb}_Packages* >/dev/null 2>&1 || $SUDO apt-get update -q </dev/null
`;
	await runInstallScript(vm, ctl, "packages", ["-lc", `set -e
${SUDO_SH}
${foreign}${aptInstall(paths.map(q).join(" "), `$SUDO apt-get install ${files.map((f) => `./${guestName(f.name)}`).join(" ")}`, "--no-install-recommends --allow-downgrades")}`]);
	ctl.cancelable(false);
	const seen = await inspect(vm, "deb", arch, names);
	await extras(vm, ctl, windowPackages(seen, "deb"), seen.elf, arch);
	const pkg = names[0]!.replace(/:.*/, ""), ids: string[] = [];
	for (const a of seen.apps.slice(0, 12)) {
		const id = appId(seen.apps.length === 1 && names.length === 1 ? pkg : a.path.replace(/^.*\//, "").replace(/\.desktop$/, ""));
		if (ids.includes(id)) { ids.push(id); continue; }
		await keep(vm, record("deb", id, a, a.exec, arch, { ...(seen.has.has("electron") ? { electron: true } : {}), pkg: names.length === 1 ? names[0]! : (await sh(vm, 'dpkg -S -- "$1"', [a.path])).replace(/: \/.*$/s, "") }), a.path, a.icon);
		ids.push(id);
	}
	// Of several, the one named after the package.
	const main = ids.length === 1 ? ids[0] : names.length === 1 ? ids[seen.apps.findIndex((a) => execProgram(a.exec).name === pkg)] : undefined;
	return { ids, bins: seen.bins, main, title: names.map((n) => n.replace(/:.*/, "")).join(", ") };
}

async function installAppImage(vm: KernelHandle, file: File, info: AppImageInfo, ctl: InstallCtl, dir: string): Promise<Made> {
	ctl.plan([["copy", 50], ["extras", 50]]);
	const path = await copyIn(vm, ctl, file, dir, "copy");
	noteArch(ctl, info.arch);
	ctl.cancelable(false);
	ctl.step("Looking into it…");
	const uid = (await sh(vm, "id -u")).trim();
	const at = `${RUN}/.${dir.replace(/^.*\//, "")}`;
	try {
		const copy = (await root(vm, MOUNT_SH, [path, at, info.fs, String(info.offset), uid])).includes("copy");
		if (copy) {
			// The mount is root's to read: its copy is the user's.
			ctl.step("Copying it out…");
			await root(vm, 'cp -a "$1" "$2" && chown -R "$3" "$2" && chmod -R u+rwX "$2" && chmod u+x "$2/AppRun"', [at, `${dir}/image`, uid]);
		}
		const from = copy ? `${dir}/image` : at;
		const seen = await inspect(vm, "dir", info.arch, [from]);
		const a = seen.apps[0] ?? { path: "", name: fileTitle(file.name), comment: "", exec: "", terminal: false, ids: [], icon: "" };
		if (!seen.apps.length) seen.apps.push(a);
		const libs = libPackages(seen.missing);
		if (libs.unknown.length) ctl.log(`[installer] it also loads ${libs.unknown.join(", ")}, which the system does not have`);
		await extras(vm, ctl, [...libs.packages, ...windowPackages(seen, "appimage", info.arch)], path, info.arch);
		const id = appId(a.name), name = `${guestName(file.name).replace(/\.appimage$/i, "").replace(/\s*\(\d+\)$/, "")}.AppImage`;
		const home = (await sh(vm, 'printf %s "$HOME"'));
		const r = record("appimage", id, a, execProgram(a.exec).args, info.arch, { file: name, fs: info.fs, offset: info.offset, ...(seen.has.has("electron") ? { electron: true } : {}), ...(seen.has.has("dotnet") ? { dotnet: true } : {}), ...(copy ? { image: true } : {}) });
		// The old version's mount, if it was open since the boot.
		await root(vm, 'umount -l "$1" 2>/dev/null; exit 0', [`${RUN}/${id}`]);
		await keep(vm, r, `${home}/Applications/${name}`, a.icon, path, `${home}/Applications/${name}`);
		if (copy) await sh(vm, 'mv "$1" ~/.apps/"$2"/image', [`${dir}/image`, id]);
		return { ids: [id], bins: [], main: id, title: r.title };
	} finally {
		await root(vm, 'umount -l "$1" 2>/dev/null; rmdir "$1" 2>/dev/null; exit 0', [at]).catch(() => {});
	}
}

/** Run `task` in an installer window, with a directory in the guest for its files; then show or start what it made. */
async function install(vm: KernelHandle, title: string, task: (ctl: InstallCtl, dir: string) => Promise<Made>, start: boolean): Promise<void> {
	const ui = KW.ui!, id = `install-${appId(title)}`;
	const meta: AppMeta = { id, title, glyph: BOX, colors: BOX_COLORS };
	let made: Made | undefined;
	const ok = await runInstall({ id, title, icon: BOX, colors: BOX_COLORS }, meta, createElement(Installer, { id }), async (ctl) => {
		const dir = (await sh(vm, "mkdir -p ~/.apps/.incoming && mktemp -d ~/.apps/.incoming/XXXXXX", [], ctl.signal)).trim();
		try {
			made = await task(ctl, dir);
			await loadInstalled(vm);
		} finally {
			await sh(vm, 'rm -rf -- "$1"', [dir]).catch(() => {});
		}
	});
	if (!ok || !made) return;
	const apps = INSTALLED.apps.filter((a) => made!.ids.includes(a.id));
	if (apps.length) {
		ui.toast(`${apps.map((a) => a.title).join(", ")} installed: in the launcher, under Installed`, { ms: 5000 });
		const main = start && apps.find((a) => a.id === made!.main);
		if (main) await launch(main);
	} else if (made.bins.length) {
		const b = made.bins;
		ui.toast(`${made.title} installed: type ${b.slice(0, 3).join(" or ")}${b.length > 3 ? " …" : ""} in a terminal`, { ms: 9000 });
	} else ui.toast(`${made.title} installed (it has no app to open)`, { ms: 6000 });
}

/** Why package files cannot be installed here, or null. */
export function installBlocker(): string | null {
	return guestDistro() === "debian" ? null : "Apps install on Debian only: Settings, Machine, Distro";
}

/** Install the .deb and .AppImage files among `files` (see the top of this file), and start the app when it is one. */
export async function installPackages(vm: KernelHandle, files: readonly File[]): Promise<void> {
	const ui = KW.ui!;
	const debs: File[] = [], images: { file: File; info: AppImageInfo }[] = [];
	for (const f of files) {
		const kind = packageKind(f.name);
		if (!kind) continue;
		try {
			const info = await checkPackage(f, kind);
			if (info.kind === "deb") debs.push(f);
			else images.push({ file: f, info });
		} catch (e) {
			ui.toast(`${f.name}: ${(e as Error)?.message ?? e}`, { ms: 9000 });
		}
	}
	const one = debs.length + images.length === 1;
	const jobs: Promise<void>[] = [];
	if (debs.length) {
		const title = fileTitle(debs[0]!.name) + (debs.length > 1 ? ` and ${debs.length - 1} more` : "");
		jobs.push(install(vm, title, (ctl, dir) => installDebs(vm, debs, ctl, dir), one));
	}
	for (const { file, info } of images) jobs.push(install(vm, fileTitle(file.name), (ctl, dir) => installAppImage(vm, file, info, ctl, dir), one));
	await Promise.all(jobs.map((j) => j.catch((e) => ui.toast(`Not installed: ${(e as Error)?.message ?? e}`, { ms: 6000 }))));
}

// ---- removing --------------------------------------------------------------------------

/** Remove an installed app, once the user confirms: its package (and the other apps of it), or its AppImage. Its settings and files stay. */
export async function uninstall(id: string): Promise<void> {
	const ui = KW.ui!, vm = KW.vm as KernelHandle | undefined, r = records.get(id);
	if (!vm || !r) return;
	if (INSTALLED.apps.some((a) => a.id === id && appTerminal(a))) { ui.toast(`${r.title} is open: close it first`); return; }
	const others = r.kind === "deb" ? [...records.values()].filter((x) => x.id !== id && x.pkg === r.pkg).map((x) => x.title) : [];
	if (!await ui.ask({ title: `Uninstall ${r.title}?`, msg: `${r.kind === "deb" ? `This removes the package ${r.pkg}${others.length ? `, ${others.join(", ")} too` : ""}` : "This deletes its AppImage"}. Files you made with it stay.`, ok: "Uninstall", danger: true })) return;
	const t = ui.toast(`Uninstalling ${r.title}…`, { ms: 120_000 });
	try {
		if (r.kind === "deb") await root(vm, 'DEBIAN_FRONTEND=noninteractive exec apt-get remove -y -q -o DPkg::Lock::Timeout=600 "$1" </dev/null', [r.pkg!]);
		else {
			await root(vm, 'umount -l "$1" 2>/dev/null; exit 0', [`${RUN}/${id}`]);
			await sh(vm, 'rm -f -- "$(cat ~/.apps/"$1"/probe)"', [id]);
		}
		await sh(vm, 'rm -rf -- ~/.apps/"$1"', [id]);
		ui.toastHide(t);
		ui.toast(`${r.title} uninstalled`);
	} catch (e) {
		ui.toastHide(t);
		ui.toast(`${r.title} not uninstalled: ${(e as Error)?.message ?? e}`, { ms: 9000 });
	}
	await loadInstalled(vm);
}
