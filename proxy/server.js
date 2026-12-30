// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// The guest's internet access for a rekernel page on a host of its own
// (README.md here): a Wisp server that opens the guest's TCP connections and
// UDP flows, for the pages in ORIGINS only.
//
//   ORIGINS=https://NAME.github.io npm start
//
// Environment: ORIGINS (comma-separated page origins; required), PORT (8080).
// Its own network stays out of reach: wisp-js refuses loopback and private
// addresses. Port 25 is refused too, so that it sends no mail. The Origin
// check keeps other web pages out, not programs, which can send any Origin.
import http from "node:http";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";

const origins = (process.env.ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
if (!origins.length) throw new Error("set ORIGINS to your page's origin, such as https://NAME.github.io");

logging.set_level(logging.WARN); // no log of who connects where
Object.assign(wisp.options, { port_blacklist: [25], stream_limit_total: 256 });

const server = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(`rekernel proxy: running, for ${origins.join(", ")}\n`);
});
server.on("upgrade", (req, socket, head) => {
	socket.on("error", () => {});
	// A path that ends in / is Wisp's; any other would be wisp-js's older protocol.
	if (!origins.includes(req.headers.origin ?? "") || !req.url.endsWith("/"))
		return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
	wisp.routeRequest(req, socket, head);
});
server.listen(Number(process.env.PORT) || 8080, () => console.log(`Wisp on port ${server.address().port} for ${origins.join(", ")}`));
