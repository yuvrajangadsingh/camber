# camber

A free, open-source Arc alternative for macOS, Windows and Linux, with Arc's sidebar, spaces,
pinned tabs and command bar. It imports your spaces, pinned tabs and folders from Arc, which stops
working on December 22, 2026.

By default, tabs you haven't looked at for an hour give their memory back and stay in the
sidebar; the tab on screen and tabs playing sound stay loaded. With 23 tabs open, camber went from
4.9 GB to 0.85 GB after the unload (summed RSS of every camber process, from source in demo mode on
an M5 MacBook Air).

Download: [latest release](https://github.com/yuvrajangadsingh/camber/releases/latest) ·
Website: [yuvrajangadsingh.com/camber](https://www.yuvrajangadsingh.com/camber)

Made by [Yuvraj Angad Singh](https://github.com/yuvrajangadsingh)

[![As seen on Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)

https://github.com/user-attachments/assets/d8d78073-6ded-470b-b945-4a316469ab22

## Why

Arc is being sunset on Dec 22 2026. It was closed source, so nobody can fork it.
camber keeps the parts people liked: a vertical sidebar, spaces with their own
logins, pinned tabs and folders, and a keyboard command bar. No AI features.

Why Electron: it ships the same Chromium as Chrome (156 today), and Electron
already runs on macOS, Linux and Windows, so camber does too from day one with
no Chromium fork to port. A new Chromium is an Electron version bump
(Dependabot opens the PR), not a Chromium build.

## Download

Get the installer for your system from the
[releases page](https://github.com/yuvrajangadsingh/camber/releases) and check it
against `SHA256SUMS.txt`. What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

On macOS, Homebrew installs it too and clears the quarantine flag, so the app opens
without the warning below:

```sh
brew install yuvrajangadsingh/tap/camber
```

| OS | File | Tested |
| --- | --- | --- |
| macOS, Apple Silicon | `camber-<version>-arm64.dmg` | launched in CI (GitHub's Apple Silicon runner) and from the DMG on a Mac |
| macOS, Intel | `camber-<version>-x64.dmg` | launched in CI (GitHub's Intel macOS runner) |
| Windows, x64 | `camber-<version>-x64.exe` | installed silently and launched in CI |
| Linux, x64 | `.deb`, `.AppImage` | both launched in CI (Ubuntu, virtual display) |
| Linux, arm64 | `.deb`, `.AppImage` | deb launched in CI; AppImage not run yet |
| Windows, arm64 | not built yet | |

"Launched" means the app started, imported a sample Arc file and showed it in the
sidebar. Nothing is signed yet:

- macOS: the app is not notarized, so the first open is refused. Right click
  camber.app, Open, then Open again. On macOS 15 and later: try to open it once,
  then System Settings > Privacy & Security > Open Anyway. Or run
  `xattr -dr com.apple.quarantine /Applications/camber.app`.
- Windows: SmartScreen warns about an unknown publisher; More info, Run anyway.
- Linux: `sudo apt install ./camber-*.deb`, or `chmod +x camber-*.AppImage` and
  run it. If it complains about FUSE, add `--appimage-extract-and-run`.

## Run from source

```sh
npm install && npm start
```

Builds land in `dist/`: `npm run dist` (macOS), `npm run dist:linux` and
`npm run dist:win` (on Linux or in the electron-builder Docker image), or
`npm run dist:all` for everything (needs Docker).

`npm run demo` starts with a throwaway profile, and its Import from Arc reads
`demo/arc-demo.json` (three made-up spaces of public sites) instead of your Arc
data. Use it for screenshots and recordings.

## Use

Cmd on macOS, Ctrl on Linux and Windows.

| Keys | Does |
| --- | --- |
| Cmd+T | command bar: URL, DuckDuckGo search, jump to an open tab, or a page from history (Tab > Clear History empties it) |
| Cmd+L | edit the current tab's URL |
| Cmd+F, Cmd+G, Shift+Cmd+G | find in page, next match, previous match |
| Cmd+W | close tab (pinned tabs just unload) |
| Cmd+Shift+T | reopen the last closed or archived tab |
| Cmd+D | pin or unpin |
| Cmd+R, Cmd+[, Cmd+] | reload, back, forward |
| Cmd+Shift+C | copy the page's URL |
| Ctrl+Tab, Ctrl+Shift+Tab, or Cmd+Option+Down/Up (Ctrl+Alt on Linux/Windows) | next/previous tab down the sidebar |
| Cmd+S | toggle sidebar; while it is hidden, the pointer at the window's left edge brings it out |
| Cmd+=, Cmd+-, Cmd+0 | zoom in, zoom out, actual size |
| Cmd+P | print |
| Cmd+Shift+N | little window |
| Cmd+O | move the little window's page (or a peek) into the current space |
| Cmd+Shift+\ | close split view |
| Cmd+Option+Left/Right (Ctrl+Alt on Linux/Windows), or a two-finger swipe in the sidebar | previous/next space |
| Ctrl+1 to Ctrl+9 (macOS) | go to space 1 to 9 |

Right-click a page for the usual menu: open a link in a new tab or a little window, copy a
link or an image, save an image, search for selected text, spelling suggestions, extensions'
own items (in tabs and sites' popups), and Inspect.

Downloads go to your Downloads folder and show in the sidebar while they run; click a
finished one to see it in its folder, or one that stopped to pick it up again.

Drag tabs to reorder them; dropping a tab among the pinned ones pins it, and
dropping a pinned tab under New Tab unpins it. Drop a tab or a folder on another
space's dot at the bottom to move it there. Double-click a space's name, a tab or a
folder to rename it. Closing a tab takes you back to the tab you were on before it.
Unpinned tabs you haven't opened for 12 hours are closed (Tab > Archive After:
12h, 24h or Off). Tab > Archived Tabs… lists the ones closed or archived in this
space, newest first; type to search, Enter reopens. Tab > Clear Archived Tabs
empties the list.

Tab > Split with… (or "split" in the command bar) puts another tab of the space
next to the current one; click a side to make it active. Shift+click a favorite,
or Cmd+Shift+click a pinned tab, to peek at it over the page: Esc or a click
outside closes it, Open as tab keeps it. A playing video pops out into
picture-in-picture when you leave its tab and comes back when you return (Tab >
Pop out video when leaving a tab).

File > Make camber the Default Browser sends links from other apps to camber.
On Linux, if that doesn't stick, run
`xdg-settings set default-web-browser camber.desktop`. A link from outside opens
in a little window; Open in camber (Cmd+O) moves it into the current space. A site's
popup (a "Sign in with" or payment window) opens in a little window too, and goes
back to the page that opened it. From a tab, a link that wants a new tab or window gets a tab.

Each space has a profile, and each profile is its own session, so logins stay
apart. Spaces can share a profile, like in Arc.

## Moving from Arc

File > Import from Arc reads Arc's sidebar file where Arc keeps it on macOS and
on Windows. On Linux, or to bring a file from another machine, copy
`StorableSidebar.json` over and use File > Import Arc File…. On Windows and Linux
the menus (File, Tab, Help) open from the ≡ button at the top left of the sidebar.

What comes over:

- spaces with their names and colors
- Arc's profiles: spaces that shared a profile in Arc share logins in camber
- favorites (the icon grid at the top), per profile
- pinned tabs with the names you gave them in Arc
- folders, nested as deep as you had them
- unpinned (today) tabs
- history, the last 5000 pages per profile, for the command bar. It comes from
  Arc's data folder, so File > Import from Arc brings it and a sidebar file copied
  from another machine does not

Importing again replaces the spaces from the earlier import instead of adding
copies. Not imported: passwords, bookmarks, extensions, Boosts and
Easels. Split views and tab groups become plain tabs. You sign in to sites again.
For passwords, export them from Arc to a CSV file and use File > Passwords >
Import from CSV… (below).

Boosts: Tab > Boost This Site… (or type "boost" in the command bar) opens a box in
the sidebar for the site's own CSS. The page beside it changes as you type; On turns
it off without losing it, and an empty box deletes it. A Boost is per host and goes
into every tab on that host, top page only (not its frames), up to 100,000 characters.
Not yet: Arc's zap, fonts and colours, or Boosts in a peek or a little window.

Air Traffic Control: on a site, Tab > Always Open Links to This Site in This
Space, and links to it (and its subdomains) from other apps open in that space.
Tab > Forget Routing Rule for This Site undoes it.

State lives in `state.json` in the app's user data folder.

Extensions: install from the Chrome Web Store (File > Chrome Web Store), and their
buttons show up in the sidebar.

Passwords: sign in to a site and camber asks whether to save the password (Save, Not
Now, Never for This Site). It asks once the sign-in went through, so a wrong password
isn't offered. Next time the form comes up filled in. With more than one login for a
site the last used one goes in, and typing another saved username brings its password.
File > Passwords lists them with Copy Password and Delete, and has the switch to stop
asking. File > Passwords > Import from CSV… takes a password export from Chrome, Arc,
Edge, Brave, Firefox, Safari, 1Password or Bitwarden; only https sites (and local http)
come in. The file holds every password in plain text, so camber offers to move it to
the Trash afterwards.

They are sealed with the system keychain (Keychain on macOS, DPAPI on Windows, GNOME
Keyring or KWallet on Linux) and kept in `passwords.json` in the user data folder; the
site addresses and usernames in that file are not sealed. Nothing is sent anywhere and
nothing syncs. Only https pages and local http count, and a site only gets the logins
saved for that exact address. Anyone at your unlocked computer can copy a password
from the menu. On Linux without a keyring nothing is saved.

camber works out by itself whether a sign-in was sent and whether it went through, and
it can miss one: a form inside an embedded frame or a web component (shadow DOM), a
sign-in sent over a WebSocket, or one that waits behind a spinner for more than a few
seconds (a puzzle to solve) is not offered. It never saves without asking.

On macOS the builds are unsigned, so macOS treats every camber update as a new app.
After an update, the first time camber needs a saved password macOS should ask for
your login password before camber may read its own keychain entry (choose Always
Allow). I have not sat through that prompt yet: in my test a second build could not
save anything until it was allowed.

Tried on macOS (Apple Silicon), from source and in a packaged build. On Windows and
Linux the save and fill have not been run yet.

Tabs you haven't looked at for an hour give their memory back and stay in the
sidebar; clicking one loads it again (Tab > Unload After: 30m, 1h, 3h, Off). The tab
on screen, both halves of a split, tabs playing sound and tabs with a
picture-in-picture video stay loaded (a muted video popped out of an embedded player
is not noticed). Form input on an unloaded page is lost, like a reload.

Memory: 23 loaded tabs (electronjs.org docs, GitHub, Wikipedia and MDN across three
spaces) on an M5 Air took 4.9 GB; after the idle unload 0.85 GB. That is the summed
RSS of every camber process, from source in demo mode, 60 s after the last tab
opened and 30 s after the unload. Electron is not lighter than Arc's native shell;
this is what the sidebar costs with its tabs asleep.

## Known gaps

- Google sign-in: Google's browser check lets camber through to the account (before,
  it said "This browser or app may not be secure" after the email). Finishing a
  sign-in, with a password or a passkey, is untested.
- 1Password: installing it opens its sign-in page (before, the popup showed only its
  logo, with no way to sign in). Signing in, unlocking, filling and the link to the
  desktop app are untested. Bitwarden installs and opens; autofill with a logged-in
  vault is untested.
- Apple Passwords (the iCloud Passwords extension) doesn't work: macOS starts its
  helper only for browsers on Apple's list, and an unsigned camber can't be on it.
- Saved passwords: no password generator and no search in the list. CSV import
  takes one address per login (1Password 7's extra URLS column is skipped).
- No code signing, no Windows arm64 build. Updates install themselves only on Windows
  and the AppImage (from the next release on); macOS and the .deb get a note in the sidebar.
- Widevine (DRM video): Google's Widevine test stream plays on macOS (Apple Silicon).
  Netflix, Prime Video, Disney+ and Spotify web are untested, and so are Windows and Linux.
- No USB, HID, serial, Bluetooth or screen sharing: sites asking for them are refused.
- No sync or Live Folders.

## Remote debugging

Off by default. To turn it on for one run:

```sh
npx electron . --remote-debugging-port=9333
```

Anything on your machine can then drive the browser, so leave it off normally.

A script can't open a tab over the debugging port, and can't pick which profile a page
uses. For that, start camber again with `--profile=<name>` (up to 40 lowercase letters,
digits and dashes; another name exits with code 2): the running camber opens a blank tab in the space on that profile, making the
space if there is none, and the second camber quits. The script takes the new page (in
Playwright, wait for the context's `page` event), loads its URL there and closes the tab
when done. Give a scripted camber its own `--user-data-dir` so it stays apart from yours:

```sh
npx electron . --user-data-dir=/path/to/dir --remote-debugging-port=9333 &
npx electron . --user-data-dir=/path/to/dir --profile=work
```

## Status

v0. Works for daily poking around, not yet for daily driving: builds are
unsigned. camber asks GitHub for the latest release 10 seconds after startup and
every 6 hours. On Windows and the AppImage it downloads a newer release from this
repo's GitHub releases in the background and offers a Restart button in the
sidebar; it never restarts by itself. On macOS (the app isn't signed, so it can't
update itself) and the .deb it shows a note that links to the release. The full
list of what camber sends is on its
[privacy page](https://www.yuvrajangadsingh.com/camber/privacy).

camber is in beta, so you will hit bugs. Feedback in the sidebar (or Help > Report
a Bug… on macOS) opens GitHub's issue form in your browser with camber's version and
your OS filled in. That address goes to GitHub when the page opens; nothing is
posted until you submit. Ideas are welcome there too.

## License

Copyright (C) 2026 Yuvraj Angad Singh. Licensed under GPL-3.0-only, see LICENSE.
