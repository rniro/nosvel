# Third-party notices

Nosvel application source code is licensed under the MIT License.
The running container image and services include the following third-party components.
Their licenses apply to those components, not to the Nosvel source code.

## Runtime components

| Component | Version / build | License | Notes |
|---|---|---|---|
| Navidrome | 0.66.0 | GPL-3.0 | Separate service; source: https://github.com/navidrome/navidrome |
| SimpleX Chat | bundled simplex-chat binary | AGPL-3.0 | Separate service; source available from the SimpleX project |
| ffmpeg | Debian bookworm 5.1.9-0+deb12u1, built with `--enable-gpl` | GPL-2.0-or-later | Source: https://deb.debian.org/debian/pool/main/f/ffmpeg/ |
| yt-dlp | pinned in app/requirements.txt | Unlicense | https://github.com/yt-dlp/yt-dlp |
| beets | 2.14.1 | MIT | https://github.com/beetbox/beets |
| syncedlyrics | 1.0.1 | MIT | https://pypi.org/project/syncedlyrics/ |
| mutagen | 1.48.1 | GPL-2.0-or-later | https://mutagen.readthedocs.io/ |
| Pillow | 13.0.0 | MIT-CMU | https://python-pillow.org/ |
| Node.js | 24 | MIT | https://nodejs.org/ |
| Hono / @hono/node-server | 5.0.5 / 2.1.13 | MIT | https://hono.dev/ |
| @simplewebauthn/server | 14.2.1 | MIT | https://github.com/MasterKale/SimpleWebAuthn |
| altcha / altcha-lib | 3.9.1 / 2.10.0 | MIT | https://altcha.org/ |
| aws4fetch | 1.0.20 | MIT | https://github.com/aws/aws4fetch |
| qrcode | 1.5.4 | MIT | https://github.com/soldair/node-qrcode |
| web-push | 4.0.0 | MPL-2.0 | https://github.com/web-push-libs/web-push |
| ws | 8.23.4 | MIT | https://github.com/websockets/ws |
| TypeScript | 7.1.2 | Apache-2.0 | https://www.typescriptlang.org/ |
| Vitest | 5.1.2 | MIT | https://vitest.dev/ |
| tsx | 4.23.16 | MIT | https://tsx.is/ |
| nginx | distribution package | BSD-2-Clause | https://nginx.org/ |
| OpenSSH | distribution package | BSD | https://www.openssh.com/ |
| DB-IP Lite | database | CC BY 4.0 | IP Geolocation by DB-IP, https://db-ip.com/ |

## Redistribution notes

- The production container image is built and run only on the operator's server. It is not published as a public image.
- If the image or binaries are redistributed, comply with the applicable GPL/AGPL/MPL/BSD/MIT terms, including source-code availability and license notices.
- FFmpeg in the image is Debian's GPL-enabled build. The corresponding source is available from Debian's source archive.
- Navidrome and SimpleX run as separate containers. Their own license and source-distribution obligations remain in effect.
- Python and npm dependencies remain under their respective licenses; exact resolved versions are pinned by `app/requirements.txt` and `app/pnpm-lock.yaml`.
