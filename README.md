# Indoor Trainer, web version

One self-contained page (`docs/index.html`) that runs in the free Bluefy browser on an iPad. No Mac, no accounts, no server.

## Put it on the iPad
1. Host `docs/index.html` at any free HTTPS address (GitHub Pages, Netlify). Bluetooth needs HTTPS.
2. Install **Bluefy** from the App Store and allow Bluetooth when it asks.
3. Open the address in Bluefy and bookmark it.
4. iPad Settings › Display & Brightness › Auto-Lock › **Never** before training. Bluetooth stops if the iPad locks.
5. In the app's Settings, enter FTP, threshold pace, weight and maximum heart rate.
6. Close Zwift, the Wahoo app and KS Fit, then tap Connect for each device.

Always use the same address: history is stored per address, inside Bluefy. Settings has a backup button.

## What it does
- **KICKR CORE 2:** ERG over FTMS, following the workout with ramps. + and − change the watts and the change carries on through later intervals. Intensity 50 to 150%. Free ride sets a hill gradient.
- **WalkingPad:** reads belt speed over FTMS, or KingSmith's older protocol. It never moves the belt. If the belt cannot be read, enter the speed with + and −.
- **Heart rate:** Polar H10, COROS or any standard strap, one at a time.
- **Workouts:** .zwo, .fit, .erg and .mrc files, or typed: `10m 50-70%, 4x(8m 97%, 4m 55%)`.
- **Export:** a .fit activity to upload at strava.com/upload/select. No direct upload to Strava or Apple Health.
- Reconnects after dropouts and restores ERG. Sessions are saved every 10 seconds.

## Tested, and not tested
Tested with simulated devices in Chromium at iPad mini size, and the .fit files with Garmin's FIT SDK.
Not tested: Bluefy itself, a real KICKR, WalkingPad or strap, the iPad share sheet, or a Strava upload.

## Development
`npm run build` joins `src/` into `docs/index.html`. `npm test` runs the logic tests.
`node tests/e2e.cjs` and `node tests/no-bluetooth.cjs` need Playwright.
