# car_check_by_caps

Live OBD-II dashboard for ELM327 (Bluetooth) with a dark admin UI and TV mirror.

## Local run

```bash
py -3 -m pip install -r requirements.txt
py -3 -m uvicorn server:app --host 0.0.0.0 --port 8000
```

Open `http://127.0.0.1:8000` (Chrome/Edge).

## Vercel deploy (HTTPS + accurate QR links)

Web Bluetooth **requires HTTPS** — Vercel is a good fit.

1. Push this repo to GitHub.
2. Import the project in [Vercel](https://vercel.com).
3. Add env vars (Project → Settings → Environment Variables):

| Name | Required | Purpose |
|------|----------|---------|
| `UPSTASH_REDIS_REST_URL` | **Yes for TV mirror** | Shared live readings between phone and TV |
| `UPSTASH_REDIS_REST_TOKEN` | **Yes for TV mirror** | Auth for Upstash |
| `SITE_URL` | Optional | Force public URL, e.g. `https://your-domain.vercel.app` |

4. Create a free Redis DB at [Upstash](https://upstash.com) → copy REST URL + TOKEN into Vercel → Redeploy.

5. Open your Vercel URL in **Chrome/Edge** on the phone/laptop → **Connect scanner**.

6. On the TV, scan the **QR** (it encodes your real `https://….vercel.app/?tv=1` link, not a LAN IP).

### What works on Vercel

- Live dashboard UI (CDN `public/`)
- API under `/api/*`
- Web Bluetooth OBD from the browser (HTTPS)
- TV mirror via shared Upstash live store
- Simulation (marked as not vehicle data)

### What does **not** work on Vercel

- Serial / COM ports (no USB hardware in the cloud) — use Bluetooth in Chrome instead
- Long-lived local-only processes

## QR / TV link accuracy

The QR always uses the **page origin** (`https://your-app.vercel.app/?tv=1`), so custom domains and production URLs stay correct. LAN IPs are only used as a local-dev fallback.
