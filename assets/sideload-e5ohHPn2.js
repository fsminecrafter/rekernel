import{$ as e,B as t,Ct as n,Dt as r,Et as i,H as a,Lt as o,Q as s,Rt as c,St as l,Tt as u,Ya as d,Z as f,_n as p,at as m,ct as h,et as g,it as _,lt as v,nt as y,ot as b,pn as x,qa as S,rt as C,st as w,tt as T,vr as E,wt as D}from"./keys-DoHNOgKH.js";var O=d(),ee=1<<20,k=[`#f4f4f5`,`#a1a1aa`],A={svg:`<path d="M12 1.8 21.5 6.6 12 11.4 2.5 6.6Z"/><path opacity=".75" d="M2 8.3l9.2 4.7v9.4L2 17.6Z"/><path opacity=".55" d="M22 8.3 12.8 13v9.4l9.2-4.8Z"/>`},j=[`#14b8a6`,`#134e4a`],M=`/run/kw-appimage`,N=String.raw`use strict; no warnings;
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
		next unless -f $f && -s $f && -s $f <= `+ee+String.raw`;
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
`,P=`set -e
mkdir -p "$2"
mountpoint -q "$2" || mount -t "$3" -o "loop,ro,nosuid,nodev,offset=$4" "$1" "$2"
[ -e "$2/AppRun" ] || { umount "$2"; echo "it has no AppRun: this is not an AppImage" >&2; exit 1; }
u=$(getent passwd "$5" | cut -d: -f1)
[ -z "$(setpriv --reuid "$5" --clear-groups find "$2" \\( -type d ! -executable -o -type f ! -readable -o -path "$2/AppRun" -type f ! -executable \\) -print -quit 2>&1)" ] || echo copy`,F=`cd ~/.apps 2>/dev/null || exit 0
for d in app-*/; do
	d=\${d%/}
	[ -f "$d/installed.json" ] && [ -e "$(cat "$d/probe" 2>/dev/null)" ] || continue
	printf 'app '; tr -d '\\n' <"$d/installed.json"; echo
	[ -s "$d/icon" ] && { printf 'icon '; base64 -w0 "$d/icon"; echo; }
done
exit 0`,I=`set -e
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
printf '%s\\n' "$2" >"$d/installed.json"`,L=e=>(e.stderr||e.stdout).trim().split(`
`).pop()||`exit ${e.exitCode}`;async function R(e,t,n=[],r){let i=await e.exec(`/bin/sh`,[`-c`,t,`sh`,...n],{signal:r});if(i.exitCode!==0)throw Error(L(i));return i.stdout}async function z(e,t,n=[]){let r=await c(e,t,n);if(r.exitCode!==0)throw Error(L(r));return r.stdout}async function B(e,t,n,r){let i=await e.exec(`perl`,[`-`,t,String(b(n)),...r],{input:N});if(i.exitCode!==0)throw Error(`looking into it failed: ${L(i)}`);return h(i.stdout)}var V=[];function H(e){let t=Uint8Array.from(atob(e),e=>e.charCodeAt(0)),n=t[0]===137&&t[1]===80;if(!n&&!/<svg[\s>]/.test(new TextDecoder().decode(t.subarray(0,4096))))return;let r=URL.createObjectURL(new Blob([t],{type:n?`image/png`:`image/svg+xml`}));return V.push(r),r}var U=new Map,W=`$([ -c /dev/dri/renderD128 ] || echo --disable-gpu)`;function G(e,t){let n=e.kind===`appimage`,r=[e.exec,...e.electron?[W]:[]].filter(Boolean).join(` `),a=e.image?`$HOME/.apps/${e.id}/image`:`${M}/${e.id}`;return{id:e.id,title:e.title,desc:e.desc||`${e.title}, installed from ${n?`an AppImage`:`a .deb (${e.pkg})`}`,icon:t?{src:t}:void 0,colors:t?k:j,needs:e.terminal?void 0:{wayland:!0},terminal:e.terminal?`window`:void 0,packages:{debian:[]},waylandIds:e.ids,...n?{files:{"app.sh":{mode:493,content:`#!/bin/sh
# ${e.title}, from an AppImage dropped on the rekernel page: mounted (by the
# kernel, no FUSE) when it is first opened after a boot.
f=$HOME/Applications/${i(e.file)}
m=${a}
${e.image?``:`if ! [ -e "$m/AppRun" ]; then
	sudo sh -c 'mkdir -p "$2" && mount -t ${e.fs} -o loop,ro,nosuid,nodev,offset=${e.offset} "$1" "$2"' sh "$f" "$m" || exit 1
fi
`}${e.dotnet?`export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=\${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT-1}
`:``}export APPIMAGE="$f" APPDIR="$m" ARGV0="$f" OWD="$PWD"
cd "$HOME"
exec "$m/AppRun" ${r}${r?` `:``}"$@"
`}},commands:[`./app.sh`]}:{commands:[`cd && ${r}`]}}}async function K(e){if(D()!==`debian`)return;let t=await R(e,F),n=V;V=[],U.clear();let r=[],i=t.split(`
`);for(let[e,t]of i.entries()){if(!t.startsWith(`app `))continue;let n;try{n=JSON.parse(t.slice(4))}catch{continue}if(n.v!==1||!/^app-[a-z0-9-]+$/.test(n.id)||typeof n.title!=`string`||typeof n.exec!=`string`||!Array.isArray(n.ids)||U.has(n.id))continue;U.set(n.id,n);let a=i[e+1]??``;r.push(G(n,a.startsWith(`icon `)?H(a.slice(5)):void 0))}a(r.sort((e,t)=>e.title.localeCompare(t.title))),setTimeout(()=>n.forEach(e=>URL.revokeObjectURL(e)),1e3)}var q=e=>e.replace(/[\x00-\x1f\x7f]/g,` `).trim().slice(0,60),J=(e,t,n,r,i,a)=>({v:1,id:t,kind:e,title:q(n.name),desc:q(n.comment),exec:r,terminal:n.terminal,ids:n.ids,arch:i,...a}),Y=(e,t,n,r,i=``,a=``)=>R(e,I,[t.id,JSON.stringify(t),n,r,i,a]);function X(e,t,n,r,i){return t.stage(i,0),s(e,n,{dir:r,signal:t.signal,onBytes:e=>{t.stage(i,n.size?e/n.size:1),t.step(`Copying ${E(e).replace(/ MiB$/,``)} of ${E(n.size)}…`)}})}async function Z(e,t,a,s,c){let l=c!==`aarch64`&&s;if(!a.length&&!l){t.stage(`extras`,1);return}t.stage(`extras`,null),t.step(l?`Setting up the Intel translator…`:`Installing what it needs to run…`);let u=`set -e
${o}
${a.length?`[ "$(dpkg-query -W -f='\${db:Status-Status}\\n' ${a.map(i).join(` `)} 2>/dev/null | grep -cx installed)" = ${a.length} ] || {\n${n(a.map(i).join(` `),`$SUDO apt-get install ${a.join(` `)}`)}}\n`:``}${l?`$SUDO /usr/local/libexec/kw-binfmt --kw-install ${i(s)}\ncommand -v box64 >/dev/null\n`:``}`;try{await r(e,t,`extras`,[`-lc`,u])}catch(n){if(t.signal.throwIfAborted(),l&&(await e.exec(`/bin/sh`,[`-c`,`command -v box64`])).exitCode!==0)throw Error(`it is an Intel app, and its translator (box64) could not be downloaded: check the internet connection (Settings, Network), or get its ARM 64-bit version`);t.log(`[installer] ${n.message}; ${a.join(` `)}${l?` box64`:``} not installed: the app may not start`)}}var Q=(e,t)=>{t!==`aarch64`&&e.log(`[installer] made for Intel processors: it runs through a translator (box64), slowly, and may not work. An ARM 64-bit (aarch64, arm64) version runs better.`)};async function te(t,a,s,c){s.plan([...a.map((e,t)=>[`copy${t}`,20*(e.size/a.reduce((e,t)=>e+t.size,1))]),[`packages`,60],[`extras`,20]]);let l=[],u=[],d=`aarch64`;for(let[e,n]of a.entries()){let r=await X(t,s,n,c,`copy${e}`),i=await t.exec(`dpkg-deb`,[`-f`,r,`Package`,`Architecture`]),a=e=>RegExp(`^${e}: *(\\S+)`,`m`).exec(i.stdout)?.[1],o=a(`Package`),f=a(`Architecture`);if(i.exitCode!==0||!o||!f)throw Error(`${n.name}: the file is damaged or incomplete: download it again`);let p=T(f);if(!p)throw Error(`${n.name}: made for ${f} processors: get the arm64 one`);p!==`aarch64`&&(d=p),l.push(r),u.push(f===`all`?o:`${o}:${f}`)}Q(s,d),s.stage(`packages`,null),s.step(`Installing…`);let p=y(d),m=d===`aarch64`?``:`dpkg --print-foreign-architectures | grep -qx ${p} || $SUDO dpkg --add-architecture ${p}
ls /var/lib/apt/lists/*_binary-${p}_Packages* >/dev/null 2>&1 || $SUDO apt-get update -q </dev/null
`;await r(t,s,`packages`,[`-lc`,`set -e
${o}
${m}${n(l.map(i).join(` `),`$SUDO apt-get install ${a.map(e=>`./${f(e.name)}`).join(` `)}`,`--no-install-recommends --allow-downgrades`)}`]),s.cancelable(!1);let h=await B(t,`deb`,d,u);await Z(t,s,v(h,`deb`),h.elf,d);let g=u[0].replace(/:.*/,``),_=[];for(let n of h.apps.slice(0,12)){let r=e(h.apps.length===1&&u.length===1?g:n.path.replace(/^.*\//,``).replace(/\.desktop$/,``));_.includes(r)||await Y(t,J(`deb`,r,n,n.exec,d,{...h.has.has(`electron`)?{electron:!0}:{},pkg:u.length===1?u[0]:(await R(t,`dpkg -S -- "$1"`,[n.path])).replace(/: \/.*$/s,``)}),n.path,n.icon),_.push(r)}let b=_.length===1?_[0]:u.length===1?_[h.apps.findIndex(e=>C(e.exec).name===g)]:void 0;return{ids:_,bins:h.bins,main:b,title:u.map(e=>e.replace(/:.*/,``)).join(`, `)}}async function ne(t,n,r,i,a){i.plan([[`copy`,50],[`extras`,50]]);let o=await X(t,i,n,a,`copy`);Q(i,r.arch),i.cancelable(!1),i.step(`Looking into it…`);let s=(await R(t,`id -u`)).trim(),c=`${M}/.${a.replace(/^.*\//,``)}`;try{let l=(await z(t,P,[o,c,r.fs,String(r.offset),s])).includes(`copy`);l&&(i.step(`Copying it out…`),await z(t,`cp -a "$1" "$2" && chown -R "$3" "$2" && chmod -R u+rwX "$2" && chmod u+x "$2/AppRun"`,[c,`${a}/image`,s]));let u=l?`${a}/image`:c,d=await B(t,`dir`,r.arch,[u]),p=d.apps[0]??{path:``,name:_(n.name),comment:``,exec:``,terminal:!1,ids:[],icon:``};d.apps.length||d.apps.push(p);let h=m(d.missing);h.unknown.length&&i.log(`[installer] it also loads ${h.unknown.join(`, `)}, which the system does not have`),await Z(t,i,[...h.packages,...v(d,`appimage`,r.arch)],o,r.arch);let g=e(p.name),y=`${f(n.name).replace(/\.appimage$/i,``).replace(/\s*\(\d+\)$/,``)}.AppImage`,b=await R(t,`printf %s "$HOME"`),x=J(`appimage`,g,p,C(p.exec).args,r.arch,{file:y,fs:r.fs,offset:r.offset,...d.has.has(`electron`)?{electron:!0}:{},...d.has.has(`dotnet`)?{dotnet:!0}:{},...l?{image:!0}:{}});return await z(t,`umount -l "$1" 2>/dev/null; exit 0`,[`${M}/${g}`]),await Y(t,x,`${b}/Applications/${y}`,p.icon,o,`${b}/Applications/${y}`),l&&await R(t,`mv "$1" ~/.apps/"$2"/image`,[`${a}/image`,g]),{ids:[g],bins:[],main:g,title:x.title}}finally{await z(t,`umount -l "$1" 2>/dev/null; rmdir "$1" 2>/dev/null; exit 0`,[c]).catch(()=>{})}}async function $(n,r,i,a){let o=S.ui,s=`install-${e(r)}`,c={id:s,title:r,glyph:A,colors:j},l;if(!await p({id:s,title:r,icon:A,colors:j},c,(0,O.createElement)(x,{id:s}),async e=>{let t=(await R(n,`mkdir -p ~/.apps/.incoming && mktemp -d ~/.apps/.incoming/XXXXXX`,[],e.signal)).trim();try{l=await i(e,t),await K(n)}finally{await R(n,`rm -rf -- "$1"`,[t]).catch(()=>{})}})||!l)return;let d=t.apps.filter(e=>l.ids.includes(e.id));if(d.length){o.toast(`${d.map(e=>e.title).join(`, `)} installed: in the launcher, under Installed`,{ms:5e3});let e=a&&d.find(e=>e.id===l.main);e&&await u(e)}else if(l.bins.length){let e=l.bins;o.toast(`${l.title} installed: type ${e.slice(0,3).join(` or `)}${e.length>3?` …`:``} in a terminal`,{ms:9e3})}else o.toast(`${l.title} installed (it has no app to open)`,{ms:6e3})}function re(){return D()===`debian`?null:`Apps install on Debian only: Settings, Machine, Distro`}async function ie(e,t){let n=S.ui,r=[],i=[];for(let e of t){let t=w(e.name);if(t)try{let n=await g(e,t);n.kind===`deb`?r.push(e):i.push({file:e,info:n})}catch(t){n.toast(`${e.name}: ${t?.message??t}`,{ms:9e3})}}let a=r.length+i.length===1,o=[];if(r.length){let t=_(r[0].name)+(r.length>1?` and ${r.length-1} more`:``);o.push($(e,t,(t,n)=>te(e,r,t,n),a))}for(let{file:t,info:n}of i)o.push($(e,_(t.name),(r,i)=>ne(e,t,n,r,i),a));await Promise.all(o.map(e=>e.catch(e=>n.toast(`Not installed: ${e?.message??e}`,{ms:6e3}))))}async function ae(e){let n=S.ui,r=S.vm,i=U.get(e);if(!r||!i)return;if(t.apps.some(t=>t.id===e&&l(t))){n.toast(`${i.title} is open: close it first`);return}let a=i.kind===`deb`?[...U.values()].filter(t=>t.id!==e&&t.pkg===i.pkg).map(e=>e.title):[];if(!await n.ask({title:`Uninstall ${i.title}?`,msg:`${i.kind===`deb`?`This removes the package ${i.pkg}${a.length?`, ${a.join(`, `)} too`:``}`:`This deletes its AppImage`}. Files you made with it stay.`,ok:`Uninstall`,danger:!0}))return;let o=n.toast(`Uninstalling ${i.title}…`,{ms:12e4});try{i.kind===`deb`?await z(r,`DEBIAN_FRONTEND=noninteractive exec apt-get remove -y -q -o DPkg::Lock::Timeout=600 "$1" </dev/null`,[i.pkg]):(await z(r,`umount -l "$1" 2>/dev/null; exit 0`,[`${M}/${e}`]),await R(r,`rm -f -- "$(cat ~/.apps/"$1"/probe)"`,[e])),await R(r,`rm -rf -- ~/.apps/"$1"`,[e]),n.toastHide(o),n.toast(`${i.title} uninstalled`)}catch(e){n.toastHide(o),n.toast(`${i.title} not uninstalled: ${e?.message??e}`,{ms:9e3})}await K(r)}export{re as installBlocker,ie as installPackages,K as loadInstalled,ae as uninstall};