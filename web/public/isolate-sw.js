// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// Cross-origin isolation where the server cannot send headers (GitHub Pages):
// a service worker over the whole page that adds COOP, COEP and CORP to every
// response of its own origin. Only a KW_BASE build registers it (vite.config.ts,
// rekernel:static), as the page's first script; the first visit then loads
// the page once more, through this worker. The guest preview keeps its own
// worker (vm-sw.js), whose scope below this one wins there.
"use strict";

self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });

self.addEventListener("fetch", (event) => {
	const req = event.request;
	if (new URL(req.url).origin !== location.origin) return;
	if (req.cache === "only-if-cached" && req.mode !== "same-origin") return; // a request fetch() refuses
	event.respondWith((async () => {
		const res = await fetch(req);
		if (res.status === 0 || res.type === "error") return res; // opaque (a redirect): as it is
		const headers = new Headers(res.headers);
		headers.set("cross-origin-opener-policy", "same-origin");
		headers.set("cross-origin-embedder-policy", "require-corp");
		headers.set("cross-origin-resource-policy", "same-origin");
		return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
	})());
});
