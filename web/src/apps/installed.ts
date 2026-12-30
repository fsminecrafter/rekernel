// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// The launcher's Installed folder: the apps the user installed by dropping a
// .deb or an .AppImage on the page (sideload.ts), which reads them from the
// guest and sets them here. A group like the others (index.ts GROUPS), but
// its apps change while the page runs: what lists them re-renders with
// useInstalled(). Empty, it is not shown. The registry (wm.ts desktop.apps),
// which the Dock's pins resolve against, holds a copy of its own, replaced
// at each change, so a pinned app's tile is back once the guest has said
// what is installed.
import { useSyncExternalStore } from "react";
import type { MenuEntry } from "../components/Menu.tsx";
import { createStore } from "../store.ts";
import { desktop } from "../wm.ts";
import { defineGroup, type App, type Group, type TerminalApp } from "./types.ts";

/** The folder, whose `apps` setInstalled() replaces. */
export const INSTALLED: Group = defineGroup({
	id: "installed", title: "Installed", desc: "The apps you installed: drop a .deb or an .AppImage on the page",
	// Crafted: a box with an arrow into it.
	icon: { svg: '<path d="M12 2.5v9.2M8.2 8.2l3.8 3.8 3.8-3.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path fill-rule="evenodd" d="M4 13h4.2a4 4 0 0 0 7.6 0H20a1 1 0 0 1 1 1v5.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V14a1 1 0 0 1 1-1Z"/>' },
	colors: ["#14b8a6", "#134e4a"],
}, []);

const installed$ = createStore<{ apps: readonly App[] }>({ apps: INSTALLED.apps });
let unregister = desktop.apps.add({ ...INSTALLED });

/** The installed apps, from now on. */
export function setInstalled(defs: readonly TerminalApp[]): void {
	INSTALLED.apps = defineGroup(INSTALLED, [...defs]).apps;
	unregister();
	unregister = desktop.apps.add({ ...INSTALLED });
	installed$.set({ apps: INSTALLED.apps });
}

/** The installed apps, re-rendering when they change. */
export const useInstalled = (): readonly App[] => useSyncExternalStore(installed$.subscribe, () => installed$.get().apps);

/** An installed app's own menu items, after the others (none for the page's apps). */
export const installedItems = (a: App): MenuEntry[] =>
	(a.group === INSTALLED.id ? [null, { label: "Uninstall…", run: () => void import("../sideload.ts").then((m) => m.uninstall(a.id)) }] : []);

import.meta.hot?.dispose(() => unregister());
