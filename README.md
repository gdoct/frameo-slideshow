# Frameo photo service

A small service that hands out photos from an [Immich](https://immich.app) album to
the Frameo launcher (`app.framelauncher`). The launcher's **NAS photos** mode asks it
for photos and shows them natively.

It reads the image assets of one album (default `Guido`) and gives them out in random
order: every photo once before any repeats. Videos are skipped. The frame never talks
to Immich directly; images go through this service, so the Immich API key stays on the NAS.

Node.js, no dependencies, runs in Docker.

## API

| Request                  | Response                                                         |
|--------------------------|------------------------------------------------------------------|
| `GET /api/next?count=12` | `{ "album": "Guido", "photos": [{ "id": "…", "url": "photo/…" }] }`. `url` is relative to the service. `count` is 1–50. |
| `GET /photo/<id>`        | Immich's preview rendition of the photo (about 1440 px, JPEG or WebP). Only photos from the album. |
| `GET /api/info/<id>`     | Details for the toolbar's photo panel: `{ "date": "2020-05-25T18:05:43", "folder": "2020/2020-05 overig", "fileName", "place", "camera", "people": [], "description", "favorite" }`. `date` is local time where the photo was taken; `folder` is relative to the folder all album photos share. Missing values are `null`. |
| `GET /health`            | `{ "album", "images", "refreshedAt", "error" }`; HTTP 503 until the album has been read. |

The album is re-read every `REFRESH_MINUTES`, so new photos show up without a restart.

### Guest Wi-Fi code

The launcher's **Wi-Fi** toolbar button opens `<service>/wifi` for one minute. That page
shows the guest network's QR code with the SSID and password as text (Dutch and English).

| Request             | Response                                                          |
|---------------------|-------------------------------------------------------------------|
| `GET /wifi`         | The full-screen page for the frame (1280x800). It polls `/api/wifi` every 15 s and loads the new QR code when `version` changes. |
| `GET /api/wifi`     | `{ "ssid", "password", "payload", "version", "rotated_at", "sample" }`; HTTP 503 until there is an export. |
| `GET /wifi/qr.png`  | The exported QR code (1024x1024 PNG).                             |

The files come from the wifi-portal project on the NAS (`tools/make_wifi_qr.py --export-dir`),
which writes `qr.png` and then `wifi.json` to `WIFI_HOST_DIR`, mounted read-only at `/wifi`.
They are read on every request, so a monthly rotation shows up on the frame within 15 s.

The password opens the guest network (and through it, the gate), so these three paths
answer only clients in `WIFI_ALLOW` (default `192.168.2.0/24`) and return 403 to everyone
else. That includes the camera VLAN, which can reach the published port because the NAS
has an address there, and anything coming through a reverse proxy such as NPM. Docker keeps
the real client address, so the check works with the published port.

## Running it

You need Docker with the Compose plugin and an Immich API key.

1. In Immich, go to **Account settings > API keys** and create a key with the
   permissions `album.read`, `asset.read` and `asset.view`.
2. Configure and start:

   ```sh
   cp .env.example .env     # then edit .env
   docker compose up -d --build
   ```

3. Check `http://<host>:8088/health`. It should list the album and the number of images.
4. On the frame, set the **NAS photos** mode's service URL to `http://<host>:8088`.

`.env` settings:

| Variable                       | Meaning                                                       |
|--------------------------------|---------------------------------------------------------------|
| `BIND_ADDR`, `PORT`            | Address and host port the service is published on (default `8088`) |
| `IMMICH_URL`                   | Immich server, as reachable from the container, e.g. `http://192.168.1.10:2283` |
| `IMMICH_API_KEY`               | API key from step 1                                           |
| `IMMICH_ALBUM`                 | Album name (case-insensitive) or album id (default `Guido`)   |
| `REFRESH_MINUTES`              | How often the album is re-read (default `60`)                 |
| `NODE_TLS_REJECT_UNAUTHORIZED` | `0` to accept a self-signed certificate on `IMMICH_URL`       |
| `WIFI_HOST_DIR`                | Folder with wifi-portal's export (`qr.png`, `wifi.json`), normally `/var/lib/guest-wifi`. It must exist before the container starts, or Docker creates it owned by root. |
| `WIFI_ALLOW`                   | IPv4 ranges (comma-separated) allowed to read the Wi-Fi code (default `192.168.2.0/24`) |
| `DEPLOY_HOST`, `DEPLOY_DIR`    | Used by `deploy.sh`                                           |

`.env` is git-ignored. Only `.env.example` is committed.

### Deploying to the NAS

```sh
./deploy.sh
```

This rsyncs the project, including `.env`, to `DEPLOY_HOST:DEPLOY_DIR` and runs
`docker compose up -d --build` there. It requires SSH key access to that host.
Without `rsync` (e.g. Git Bash on Windows) it sends a tarball over SSH instead and
replaces the remote directory's contents.

### Running without Docker

```sh
IMMICH_URL=http://192.168.1.10:2283 IMMICH_API_KEY=... node src/server.mjs
```

It listens on port 8080 (`LISTEN_PORT` changes that).

## Layout

```
src/server.mjs      the service
Dockerfile, docker-compose.yml, deploy.sh, .env.example
```
