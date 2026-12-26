# Security

## Reporting a problem

Please do not open a public issue. Use **Report a vulnerability** in this repository's Security tab: only the maintainers see it. Say what an attacker can do, how to reproduce it, the commit, and the browser or Worker settings. We aim to answer within 72 hours, and agree with you on when to publish.

A problem in the compiler, the proofs, the server or the Wasm host of [`outcome-lang`](https://github.com/Outcome-Lang) can be reported here as well; say so in the title.

Fixes go to the latest commit of `main` only. A deployed Worker has the version it was written with: write it again with `ol-cloudflare` and deploy it to get them.

## What the Worker holds

- With Cloudflare Access on (`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`), nothing is served, static files included, before the sign-in is checked. A program learns who is asking from `x-ol-user`, which no client can set, and never sees the sign-in itself.
- A page of another site cannot send a request other than GET, HEAD and OPTIONS, nor open a WebSocket. A program that changes something when it is asked with GET is not protected by this.
- A `to net` request goes only where its contract says. Its secrets go over https only, or to a binding of the Worker or the same machine, and are covered in what the reply repeats of them.
- A tick whose change cannot be stored did not happen: nothing it sends goes out.
- Requests, uploads, messages and replies have size limits, and each `to net` request a deadline.

## What the page renderer holds

`ol-dom.js` drops script-like elements, event-handler attributes, and every URL that is not http(s), mailto or a path (but for a picture an `<img>` holds itself, as a `data:` URL). In a native host's window, no link or form takes the window to another page.

## What they do not

- Without Access, anyone who can reach the Worker can use the program, and with `--instances` make instances of it by asking for new names, up to `OL_MAX_INSTANCES`.
- There is no limit on how many requests a visitor sends. Use Cloudflare's rate limiting rules.
- `password_hash` runs in the object that answers every request of its instance, so sign-in attempts slow the others down.
- An uploaded file is kept as it was sent. It is served so that it cannot act as a page of the site, but nothing looks at what is in it.

## Settings that take a protection away

- `OL_DEV_USER` is who everyone is while Access is off. It is for `wrangler dev`.
- `OL_SHOW_ERRORS=1` puts the reason a request failed in its reply, which can name the program's facts.
- `OL_ALLOW_CROSS_ORIGIN_POST=1` lets pages of other sites send requests.
- `OL_NET_ALLOW_HTTP_SECRETS=HOST,...` lets secrets go to these hosts without encryption, and `1` to any.
