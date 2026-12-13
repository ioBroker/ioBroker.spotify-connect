# Older changes
## 0.1.4 (2026-11-08)
- (@GermanBluefox) No restart loop if PipeWire cannot run: the adapter restarts with a growing delay (30s up to 30 min)
- (@GermanBluefox) Log the output of PipeWire/WirePlumber when they exit, so the reason is visible without debug level

## 0.1.3 (2026-11-07)
- (@GermanBluefox) Debian 12 / Raspberry Pi OS Bookworm: Soloist is started with a private glibc from Debian 13

## 0.1.2 (2026-11-07)
- (@GermanBluefox) Check glibc version on start: Soloist needs glibc 2.38+ (Debian 13, Ubuntu 24.04), not Debian 12
- (@GermanBluefox) Log the real reason when the downloaded Soloist binary does not start

## 0.1.1 (2026-11-07)
- (@GermanBluefox) Updated packages

## 0.1.0 (2026-11-07)
- (@GermanBluefox) initial release: Spotify Connect receiver based on Spotify Soloist with automatic installation and updates
