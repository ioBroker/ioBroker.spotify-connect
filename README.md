![Logo](admin/spotify-connect.png)

# ioBroker.spotify-connect

[![Test and Release](https://github.com/ioBroker/ioBroker.spotify-connect/actions/workflows/test-and-release.yml/badge.svg)](https://github.com/ioBroker/ioBroker.spotify-connect/actions/workflows/test-and-release.yml)

**Spotify Connect receiver for ioBroker.** The adapter appears as a speaker in the Spotify app on your phone or PC.
Whatever you play there is streamed over HTTP to any player in ioBroker that accepts a URL, for example
the satellites of `ioBroker.assistant` (ThirdReality Voice & Music Assistant), Dune HD players or other
devices with a `media.url` state.

It is based on [Spotify Soloist](https://developer.spotify.com/documentation/soloist), the official headless
Spotify Connect client from Spotify. It does not use reverse engineered Spotify clients.

```
Spotify app  ->  Soloist  ->  PulseAudio server in the adapter  ->  ffmpeg  ->  HTTP stream  ->  media.url state  ->  speaker
```

## Requirements

- Linux on arm64 (Raspberry Pi 3/4/5), armv7 or x86_64 based on Debian or Ubuntu. Alpine (musl) is not supported.
- Spotify's Soloist builds need **glibc 2.38 or newer** (Debian 13 Trixie, Raspberry Pi OS based on Trixie,
  Ubuntu 24.04 or newer). On older systems like Debian 12 / Raspberry Pi OS Bookworm (glibc 2.36) the adapter
  downloads `libc6` and `libatomic1` from Debian 13 into its own data folder (about 3 MB) and starts Soloist
  with this glibc. The system libraries are not changed. An OS upgrade is still the cleaner solution.
- Docker: the official ioBroker image v12 or newer (Debian 13 Trixie) runs Soloist directly, older images use
  the private glibc described above. Packages installed by the adapter are lost when the container is recreated,
  so add them to the container environment: `PACKAGES="libpulse0"`.
- A Spotify **Premium** account to create the Soloist API key. Free accounts can play on the device afterwards.
- Internet access at least every few weeks (Soloist builds expire after 90 days, see below).

Everything else is set up by the adapter:

- the only system package, `libpulse0`, is installed with `sudo apt-get`, which standard ioBroker installations
  allow. Soloist loads this client library at runtime,
- ffmpeg comes with the npm package `ffmpeg-static`. Its binary is downloaded from GitHub during the installation.
  If that fails, an `ffmpeg` of the system is used and installed with `sudo apt-get` if necessary,
- Spotify Soloist is downloaded from Spotify's servers on first start,
- the adapter contains a small PulseAudio server for exactly one purpose: it takes the audio from Soloist and
  passes it to ffmpeg. No audio system is started, it needs no login session and does not touch sound cards or
  Bluetooth devices of the system.

## Getting the Soloist API key

1. Log in to the [Spotify for Developers dashboard](https://developer.spotify.com/dashboard) with your Spotify account
   and accept the developer terms if asked.
2. Open the [Spotify Soloist API Key page](https://developer.spotify.com/dashboard/soloist).
3. Accept the Spotify terms if asked and generate the key.
4. Copy the key (it starts with `spak_`) into the instance settings.

Do not share the key. Every user must generate an own key.

The same instructions with direct links are shown in the instance settings.

## Configuration

| Tab      | Setting                  | Description                                                                             |
|----------|--------------------------|-----------------------------------------------------------------------------------------|
| Spotify  | Soloist API key          | Key from the Soloist API key page, stored encrypted                                     |
| Spotify  | Device name              | Name shown in the Spotify app, e.g. "Living room"                                       |
| Players  | Players                  | States with role `media.url` that receive the stream URL while you play                 |
| Players  | Stop players after pause | Seconds after a pause until the players are stopped (default 30, at most 86400)         |
| Advanced | Address                  | Address the players use to reach ioBroker. Empty = detected automatically               |
| Advanced | Stream port              | HTTP port of the stream (default 8097)                                                  |
| Advanced | Stream format            | MP3 256 kbit/s or FLAC                                                                  |
| Advanced | Local Soloist API port   | Port of the Soloist WebSocket API on 127.0.0.1 (default 9090). Must differ per instance |

For a ThirdReality speaker in `ioBroker.assistant` use
`assistant.0.satellites.<Name>.controls.linux_voice_assistant_media_player.url`.

On the first use open the Spotify app, tap the device icon and select the device name. This logs Soloist into
your account. The login is stored and survives restarts.

Several rooms: create one instance per Spotify Connect device, each with its own device name, stream port and API port.

## States

| State                                                               | Description                                           |
|---------------------------------------------------------------------|-------------------------------------------------------|
| `info.connection`                                                   | Soloist runs and is logged in to Spotify              |
| `info.loggedIn`, `info.active`                                      | Logged in / this is the active Spotify Connect device |
| `info.soloistVersion`, `info.buildDate`, `info.expiresInDays`       | Installed Soloist build and remaining lifetime        |
| `info.lastUpdateCheck`, `info.updateError`                          | Result of the last update check                       |
| `player.status`                                                     | `idle`, `playing`, `paused` or `buffering`            |
| `player.state`                                                      | 0 pause, 1 play (also while buffering), 2 stop        |
| `player.title`, `player.artist`, `player.album`, `player.cover`     | Current track                                         |
| `player.duration`, `player.elapsed`                                 | Duration and position in seconds                      |
| `player.context`, `player.uri`                                      | Playlist or album, Spotify URI of the track           |
| `player.shuffle`, `player.repeat`                                   | Shuffle, repeat (see `control.repeat`)                |
| `control.play`, `control.pause`, `control.next`, `control.previous` | Buttons                                               |
| `control.volume`                                                    | Volume 0 to 100                                       |
| `control.seek`                                                      | Jump to position (seconds)                            |
| `control.shuffle`, `control.repeat`                                 | Shuffle on/off, repeat 0 off, 1 all, 2 one track      |
| `control.playUri`                                                   | Play a Spotify URI (track, album, playlist, episode)  |
| `control.activate`                                                  | Make this the active device                           |
| `stream.url`, `stream.clients`                                      | Stream URL and number of connected players            |

## Soloist updates

Spotify Soloist builds stop working 90 days after their build date. The adapter takes care of it:

- it checks Spotify's download server daily, every 6 hours when less than 30 days are left,
- a new build is downloaded, tested and installed; the old binary is kept as `soloist.bak`,
- Soloist is restarted with the new build when nothing is playing, at the latest 3 days before expiry,
- if a build has expired (exit code 10), a new one is downloaded immediately,
- if updates fail, for example without internet, an ioBroker notification is shown.

Spotify does not allow redistributing Soloist, so the adapter never ships the binary. It always downloads it from
Spotify's official download server on your device.

## Notes

- Soloist accepts the API key only as a command line argument, so local users of the system can see it in the
  process list.
- The audio stream has no access control: every device in your network that can reach the stream port can listen to
  it. Do not make this port available from the internet.
- The players are not synchronized with each other. For synchronized multiroom audio a different protocol is needed.
- By using Spotify Soloist you accept the [Spotify Terms and Conditions of Use](https://www.spotify.com/legal/end-user-agreement/).
- Spotify is a trademark of Spotify AB. This adapter is not affiliated with or endorsed by Spotify.

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
- (@GermanBluefox) New state `player.state` (role `media.state`: 0 pause, 1 play, 2 stop), so that the device is recognized as a media player. `player.status` stays as text and has the role `text` now
- (@GermanBluefox) Soloist is no longer started twice after its build expired and a new one was installed
- (@GermanBluefox) `control.activate` has the role `button`: `button.press` is only for buttons that report a press
- (@GermanBluefox) The stream port and the Soloist API port are registered as used resources (js-controller 8)
- (@GermanBluefox) `control.volume` and `control.seek` ignore values that are not a number
- (@GermanBluefox) "Stop players after pause" is limited to 24 hours. Very large values stopped the instance
- (@GermanBluefox) All downloads have a time limit
- (@GermanBluefox) A failed state update or an unexpected message from Soloist does not stop the instance anymore

### 0.2.0 (2026-12-13)
- (@GermanBluefox) Breaking change: `player.repeat` and `control.repeat` are numbers as the role `media.mode.repeat` requires: 0 off, 1 all (playlist, album), 2 one (track). `control.repeat` still accepts `off`, `context` and `track`
- (@GermanBluefox) `control.activate` has the role `button.press`
- (@GermanBluefox) The names of all states are translated into all languages
- (@GermanBluefox) The author in `io-package.json` is the same as in `package.json`

### 0.1.6 (2026-11-30)
- (@sadam6752-tech) The audio stream is sent without chunked transfer encoding: ESPHome media players do not hang anymore when they stop it
- (@GermanBluefox) On stop, js-controller waits up to 4 seconds until Soloist has exited
- (@GermanBluefox) All timers use the timer functions of the adapter
- (@GermanBluefox) Soloist gets the PulseAudio settings with `env`, the adapter does not copy its environment anymore
- (@GermanBluefox) Requires js-controller 6.0.11 and admin 7.6.20. The package can only be installed on Linux
- (@GermanBluefox) The settings dialog sets all sizes for small and large screens
- (@GermanBluefox) Description and notification translated into all languages

### 0.1.5 (2026-11-08)
- (@GermanBluefox) PipeWire and WirePlumber are not needed anymore: the adapter takes the audio from Soloist with an own small PulseAudio server. The only required system package is `libpulse0`
- (@GermanBluefox) ffmpeg comes with the adapter (`ffmpeg-static`), a system ffmpeg is only the fallback
- (@GermanBluefox) The stream starts faster: the first audio arrives after about 0.2 seconds
- (@GermanBluefox) Warning in the log if Soloist reports playback but sends no audio. With log level debug, Soloist runs with `--verbose`
- (@GermanBluefox) The selection dialog for the target state shows only states with the role `media.url`
- (@GermanBluefox) `player.elapsed` counts every second during the playback, not only on events like pause or seek
- (@GermanBluefox) `control.seek` and `control.playUri` are confirmed with `ack`
- (@GermanBluefox) The volume survives a restart, it does not jump to 100% anymore

### 0.1.4 (2026-11-08)
- (@GermanBluefox) No restart loop if PipeWire cannot run: the adapter restarts with a growing delay (30s up to 30 min)
- (@GermanBluefox) Log the output of PipeWire/WirePlumber when they exit, so the reason is visible without debug level

### 0.1.3 (2026-11-07)
- (@GermanBluefox) Debian 12 / Raspberry Pi OS Bookworm: Soloist is started with a private glibc from Debian 13

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

## License

MIT License

Copyright (c) 2026 Denis Haev <dogafox@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
