# DeskHub Companion

A desktop companion app (Electron) that drives a small desk display.
The app is the host: it serves the clock and companion faces, calendar,
weather, photos, music and app shortcuts that the desk board shows.

## What it does

- Guided connections: calendar (ICS link, tested before it is saved),
  weather (pick a place, no coordinates to type), Spotify sign-in.
- Faces gallery: switchable companion faces (Flux, Moon, Dip) with
  per-companion studio scenes that follow what you are doing.
- Photos: upload from the computer, crop to the panel, show on the board.
- Music: Spotify now-playing drives the music face; playback plan
  support for timed face changes.
- Shortcuts: launch your apps from the desk board.
- Updates: the app checks GitHub Releases and installs updates
  silently on restart. The update source is baked in and is not
  shown or changeable in the app.

## Develop

    npm ci
    npm test
    npm start

Build the Windows installer:

    npm run dist:win

## Releases

Tag a version (the tag must match the version in package.json):

    git tag v1.4.0
    git push origin v1.4.0

GitHub Actions builds the one-click NSIS installer on a Windows
runner and attaches the installer, its blockmap and latest.yml to
the GitHub Release for the tag. Installed copies find the release
by themselves and update on restart.
