# rekernel proxy

A browser page cannot open TCP connections, so Linux in the page reaches the
internet through a [Wisp](https://github.com/MercuryWorkshop/wisp-protocol)
proxy. The default one takes only its own project's page and localhost. A page
hosted elsewhere, such as on GitHub Pages, needs this one.

**On Render** (its free plan sleeps when unused, so the first connection after
a while takes up to a minute): open
<https://render.com/deploy?repo=https://github.com/fsminecrafter/rekernel>,
sign in and confirm. `render.yaml` at the top of the repository has the
settings; `ORIGINS` is the address of the page.

**Anywhere else** with Node 22 or later:

```sh
cd proxy && npm install
ORIGINS=https://NAME.github.io npm start      # PORT, else 8080
```

An `https://` page needs it behind HTTPS (`wss://`).

Then give the page its address, with the slash at the end: Settings, Network,
Wisp, or `?wisp=wss://NAME.onrender.com/`, or for everyone when the page is
built: `KW_WISP=wss://NAME.onrender.com/ KW_BASE=/rekernel/ pnpm build:web`.
apt then goes through it as well.

Whoever uses your page uses your proxy's traffic, and sites see its address.
Other web pages are refused.
