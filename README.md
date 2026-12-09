# Follow Cleaner for Facebook

A Chrome extension that finds the profiles and pages you follow but haven't interacted with
in 3 months, 6 months, 1, 2 or 3+ years, and unfollows the ones you pick, slowly and safely.

Everything stays on your computer. Nothing is sent anywhere.

![Follow Cleaner dashboard](docs/screenshot.png)

## Install (Chrome, Edge, Brave)

1. Unzip this folder somewhere permanent (don't delete it later).
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `follow-cleaner` folder.
4. Click the extension's icon in the toolbar to open the dashboard.

Set Facebook's language to **English** while using it (the extension looks for buttons named
"Following", "Unfollow" and so on). If you want another language, change the button labels in Settings.

## How to use

1. **Import your Facebook data.** Request your data download from Facebook in JSON format
   (the dashboard shows exactly which boxes to tick), then drop the zip file(s) on the dashboard.
   You don't need to unzip it.
2. **Scan who you follow.** Click *Scan my Following list*. A Facebook tab opens and scrolls to
   the end. Leave it alone until the dashboard says Done. If it opens the wrong page, go to your
   profile → Friends → Following yourself and click *Scan the current Facebook tab*.
   You can also scan your Likes tab this way to add pages.
3. **Optional: scan your Activity Log** for recent months, so you don't need a new data download
   for later cleanups.
4. **Pick and unfollow.** Click a group (e.g. *1 year+*), check the list, tick ★ on anyone you
   want to keep, then **Select all** → **Unfollow selected**.

## Safety defaults (change in Settings)

- 8–16 seconds between unfollows, a 5-minute rest every 25, at most 150 per day.
- It stops by itself if Facebook shows a "temporarily blocked" message, logs you out,
  or 3 unfollows fail in a row.
- You can pause and resume. Progress is saved if you close the dashboard.

Unfollowing a friend keeps you friends; you just stop seeing their posts.

## Good to know

- "Interaction" means what Facebook records: reactions, comments, shares, tags and messages.
  Just viewing someone's posts isn't recorded, so check the list before unfollowing.
- Matching is by name. Accounts that share a name with another account you follow are marked;
  check those before unfollowing.
- Rows marked **No link** were in your data download but not found by the scan; run step 2 again
  or scan another tab (like Likes) to get their links.
- Facebook changes its pages often. If scanning or unfollowing stops working, the code to update
  is in `lib/fb-scripts.js`.
- Automating actions on Facebook is against its Terms of Service. Keep the slow speed settings
  to reduce the chance of temporary blocks.
