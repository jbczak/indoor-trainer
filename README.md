# Indoor Trainer, web version

One self-contained page (`docs/index.html`) that runs in the free Bluefy browser on an iPad. No Mac, no server.

## Put it on the iPad
1. Host `docs/index.html` at any free HTTPS address (GitHub Pages, Netlify). Bluetooth needs HTTPS.
2. Install **Bluefy** from the App Store and allow Bluetooth when it asks.
3. Open the address in Bluefy and bookmark it.
4. The app asks Bluefy to keep the screen on during a session. If it still turns off, use the backup in the app's Settings, or set Auto-Lock to Never. Bluetooth stops if the iPad locks.
5. In the app's Settings, enter FTP, threshold pace, weight and maximum heart rate.
6. Close Zwift, the Wahoo app and KS Fit, then tap Connect for each device.

Always use the same address: history is stored per address, inside Bluefy. Settings has a backup button.

## What it does
- **KICKR CORE 2:** ERG over FTMS, following the workout with ramps. + and − change the watts and the change carries on through later intervals. Intensity 50 to 150%. Free ride sets a hill gradient.
- **WalkingPad:** reads belt speed over FTMS, or KingSmith's older protocol. It never moves the belt. If the belt cannot be read, enter the speed with + and −.
- **Heart rate:** Polar H10, COROS or any standard strap, one at a time.
- **Heart rate guard:** a switch on the live screen in zone 2 work. It lowers the ERG target, or suggests a slower belt, while heart rate is over the limit from Settings.
- **Fitness:** heart rate at the same easy effort over 12 weeks, and time per week.
- **Workouts:** .zwo, .fit, .erg and .mrc files, or typed: `10m 50-70%, 4x(8m 97%, 4m 55%)`.
- **intervals.icu:** fetches planned rides and runs for the next seven days, and keeps the last copy for offline use. Connect in Settings with the API key from intervals.icu Settings › Developer Settings.
- **Strava:** uploads each saved session of two minutes or more. If offline, it uploads the next time the app opens. Create your own API app at strava.com/settings/api, set its callback domain to the host name of this page, and enter its ID and secret in Settings.
- **Keys** stay in the browser's storage. They are not in backups, the connection log or this repository.
- **Export:** every session can also be saved as a .fit file.
- Reconnects after dropouts and restores ERG. Sessions are saved every 10 seconds.

## Tested, and not tested
Tested with simulated devices and stand-ins for intervals.icu and Strava, in Chromium at iPad mini size, and the .fit files with Garmin's FIT SDK.
Not tested: the real intervals.icu and Strava services from Bluefy.

## Development
`npm run build` joins `src/` into `docs/index.html`. `npm test` runs the logic tests.
`node tests/e2e.cjs`, `node tests/guard.cjs` and `node tests/no-bluetooth.cjs` need Playwright.
The Archivo font is under the SIL Open Font License, see `src/archivo-OFL.txt`.
