# Demo Showcase

A private site for showing standalone HTML landing pages, made to run on a Raspberry Pi.

- `/` is the showcase. Visitors enter the shared password and see the demos that are switched on.
- `/admin` is the dashboard. Add, edit, reorder, replace, delete, and switch demos on or off.

It needs Node 18 or newer and nothing else. Design notes are in [docs](docs/superpowers/specs/2026-12-26-demo-showcase-design.md).

## Put it on the Pi

The Pi needs Node 18+, pm2 and nginx. pm2 keeps the app running on `127.0.0.1:3343`, nginx passes visitors to it, and Cloudflare adds HTTPS.

Replace `pi@raspberrypi.local` with your Pi's user and address, and `showcase.example.com` with the address visitors will use.

1. In PowerShell, from this folder, copy the app over:

   ```powershell
   ssh pi@raspberrypi.local "mkdir -p demo-showcase"
   scp -r lib public scripts deploy server.mjs package.json ecosystem.config.cjs pi@raspberrypi.local:demo-showcase/
   ```

2. Install it, as the user that owns your pm2 apps. This asks you to choose the admin and visitor passwords, starts the app in pm2, and adds an nginx site:

   ```powershell
   ssh -t pi@raspberrypi.local "bash demo-showcase/scripts/install-pi.sh showcase.example.com"
   ```

3. In Cloudflare, point the address at the Pi the same way as your other sites:
   - **Tunnel:** add a public hostname with the service `http://localhost:80`.
   - **DNS record:** add a proxied record (orange cloud). If your SSL mode is Full or Full (strict), also add your certificate to `/etc/nginx/sites-available/demo-showcase`, as shown in that file.

4. Turn on **Always Use HTTPS** in Cloudflare. Signing in only works over `https://`.

To update later, run steps 1 and 2 again. Your demos, passwords and nginx site stay in place.

## Good to know

- **Your HTML files must be standalone.** CSS, scripts and images have to be inside the file or loaded from full web addresses. The limit is 10 MB each.
- **Demos run in isolation**, so their scripts can't reach the dashboard. Anything a demo saves in `localStorage` or cookies is forgotten on reload.
- **Off is off.** A demo that is switched off has no card, and its direct link stops working. Tabs already open stay open until reloaded.
- **Wrong passwords:** five in a row blocks that address for 15 minutes.

## Everyday commands on the Pi

```bash
cd ~/demo-showcase
node scripts/set-password.mjs visitor
node scripts/set-password.mjs admin           # changing a password signs everyone with it out
pm2 restart demo-showcase
pm2 logs demo-showcase --lines 50             # recent messages
tar czf ~/showcase-backup.tgz data            # back up all demos and settings
```

## Run it on your computer

To look around with sample demos, run `npm run preview`. It prints the addresses and passwords, and keeps its files in `data-preview/`.

To run it with your own demos:

```powershell
node scripts/set-password.mjs admin
node scripts/set-password.mjs visitor
npm start
```

Then open <http://localhost:3343/admin>. Run the tests with `npm test`.
