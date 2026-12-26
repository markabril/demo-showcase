# Demo Showcase: design

**Intent:** a private site on a Raspberry Pi that shows demo landing pages to people the owner invites. The owner manages it from an admin dashboard. (Audience, "prospective clients", is our reading, not stated by the owner.)

## Goals
- Visitors enter a shared password, see a grid of cards (live preview, title, description), and open a demo full screen.
- The admin has a separate password and can upload one or more standalone `.html` files, edit title/description, reorder, preview, replace and delete.
- Every demo has an on/off switch. New uploads start off. Off means no card and a 404 on the direct link; the admin can still preview it.
- A master switch takes the whole showcase offline for visitors.

## Non-goals
Multi-file sites, multiple admin accounts, per-client passwords, analytics.

## Constraints
- Runs on a Raspberry Pi (Node 18+), starts on boot, light on memory.
- Reachable from anywhere through a tunnel; no router ports opened.
- Uploaded HTML must not be able to act as the admin or a visitor.
- Search engines are told to stay out. Repeated wrong passwords are blocked for a while.

## Approaches
1. **Small Node server, plain files (chosen):** one process, no database, back up by copying `data/`. Trade-off: single process only, which suits this scale.
2. Next.js/React with SQLite: richer tooling, but a heavy build and native modules on a Pi.
3. Static files behind Nginx with basic auth: least code, but no real dashboard or toggles.

## Builder's calls
- Node built-ins only, so there is nothing to `npm install` on the Pi.
- Demos are served with a `Content-Security-Policy: sandbox` header without `allow-same-origin`. Browsers then block `localStorage` and cookies, so a small in-memory stand-in is inserted when serving. Demos keep working, but forget such values on reload. Stored files are never modified.
- Passwords are scrypt-hashed, set by a command-line script. Sessions are signed, HttpOnly cookies; changing a password ends its sessions.
- 10 MB limit per HTML file.
