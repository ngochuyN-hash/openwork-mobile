OpenWork Mobile on this laptop - what the files here do
========================================================

You never need a terminal for any of this.

  start-openwork-bridge.desktop   The icon to double-click (GNOME: if it is not
                                  runnable on first click, right-click it ->
                                  "Allow launching", once). Alternative:
                                  double-click start-bridge.sh and choose Run.
  start-bridge.sh                 The actual launcher. Finds Node, provisions
                                  the room once, starts the bridge, opens a
                                  window with the pairing code.
  provision.js / room-provision.json
                                  One-time setup for this laptop's private
                                  room credentials. start-bridge.sh consumes
                                  and DELETES room-provision.json on first
                                  run - that is expected.
  show-pairing.js                 Builds the "pair your phone" page.
  ../bridge/, ../web/             The bridge and the phone app itself (synced
                                  from the desktop via Nextcloud).

First run checklist
-------------------
1. Wait until Nextcloud has finished syncing this folder.
2. Double-click the launcher.
3. A browser window shows an 8-character code and the room name (here:
   "laptop" - whatever you called this machine).
4. On the phone: Settings -> Add machine -> enter the room and the code.
5. If anything says "waiting for OpenWork restart", restart the OpenWork
   desktop app once, then tap Recheck in the phone app.

Logs (only if something goes wrong): ~/.openwork-bridge/launcher.log,
~/.openwork-bridge/bridge-stdout.log
