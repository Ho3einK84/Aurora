# 🌌 Aurora

**A premium, single-file subscription page template for the [Rebecca panel](https://github.com/rebeccapanel/Rebecca) (`dev` branch).**

Glassmorphism · usage dashboard · EN/FA RTL · white-label · Tailwind v4 + DaisyUI v5 + vanilla JS

---

## 📸 Preview

| Aurora Dark (`auroradark`) | Aurora Light (`auroralight`) |
| :---: | :---: |
| ![Aurora Dark subscription page](assets/screenshots/preview-v4.3.0.png) | ![Aurora Light subscription page](assets/screenshots/preview-light-v4.3.0.png) |
| ![Aurora Dark Smart Alerts modal](assets/screenshots/preview-alerts-v4.3.0.png) | ![Aurora Light Smart Alerts modal](assets/screenshots/preview-alerts-light-v4.3.0.png) |

*Aurora v4.4.2 (`auroradark` & `auroralight`) — true frosted glass surfaces, Apps 2.0 one-click direct binary downloads with architecture detection & versions modal, opt-in Web Push alerts with per-event controls and automatic language sync, dual usage/time rings, exact Rebecca rolling quota-reset countdown, responsive SVG bar chart with rolling 24H view and smart service forecast, smooth shake-free native mobile bottom sheets, and razor-sharp LTR/RTL BiDi typography.*

---

## ✨ Features

- **Aurora v4.2 Visual System & Mobile Layout** — balanced 4-theme chromatic hierarchy (`auroradark` midnight cyan/cobalt, `amoleddark` pure `#000000` OLED contrast with cool ice-slate accents, `auroralight` crisp alabaster glass, and authentic Rebecca panel `dev` carbon `#111111`/`#242424` with Royal Blue `#2563eb` `rebecca`), true cross-browser `backdrop-filter` glassmorphism, three-tier surface elevation (`.glass` / `.sub-tile` / `.pop-menu`), native mobile bottom-sheet modals with safe-area padding, auto-centered tab strips, responsive mobile VPN headers, and crisp LTR/RTL BiDi typography (`Inter` variable + `Dastkhat NoEn` variable).

- **Live Service Card** — usage/time rings, animated stats, exact Rebecca rolling quota-reset countdown (`1d` / `7d` / `30d` / `365d` with localized target date and hourly-worker grace window), and 5-minute background `/info` sync. Handles unlimited, never-expire, `on_hold` (showing exact pre-activation duration & *"Starts on first connect"*), reserved/queued `next_plans` badge, device limit (`ip_limit`), lifetime traffic, client-derived expired/limited states, and smart low-traffic / low-time renewal alerts.
- **Smart Web Push Alerts (Opt-in)** — native integration with Rebecca's subscription Web Push API (`80%` / `95%` data usage, `24h` before expiry, data limit reached, and expired) with a top-bar bell button, dismissible opt-in prompt, 5 per-event toggles, test notification, multi-device counter, iOS 16.4+ Home Screen PWA guide, and subdirectory proxy support. Automatically stays hidden with zero network overhead when disabled or on older Rebecca panels.
- **Support & Renewal** — top-bar quick support button with warning border highlight (`alert-active`) when subscription expiration is near or traffic is running low (automatically suppressed if a reserved plan is already queued).
- **Usage Dashboard 2.0** — rolling `24H` (hourly via UTC-day fetch), `7D`, `30D`, and true `90D` history charts (`?start=`), cycle-accurate period summary pill (Total, Daily Avg, Peak), multi-factor **Smart Service Forecast** (exposure-weighted EWMA pace, reset-aware safety margin, safe daily budget guidance, expiry & reserved-plan awareness, and sub-24h hour precision), threshold alerts, per-server breakdown, offline cache, and 5-min auto-refresh.
- **Smart Configs 2.0** — search (remarks, protocols, transports, SNI, host), protocol filters (VMess, VLESS, Trojan, Shadowsocks, Hysteria2, TUIC, SSH, WireGuard, AmneziaWG, MTProto), pin/favorite configs, clean metadata summary subline (`Reality · TCP · server:port`), click-to-inspect **Connection Details Modal** with per-field copy, localized group-by-country (`Intl.DisplayNames`), bulk select + copy, `.txt`/`.json` export, direct `.conf` download for WireGuard and AmneziaWG (with full obfuscation params), and multi-format subscription popover (`Clash Meta`, `Sing-box`, `V2Ray JSON`, `OpenWrt PassWall`, `WireGuard`).
- **VPN & Remote Access Files** (OpenVPN · WireGuard · AmneziaWG · SSTP · GRE · L2TP/IPsec · PPTP · IKEv2 · Cisco AnyConnect) — download/copy `.ovpn` and `.conf` profiles, masked credential cards with MTU/TTL/DNS, one-click Linux (`ip tunnel`) & MikroTik RouterOS (`/interface gre`) CLI commands for GRE, and Windows `.pbk` (phonebook) generation for PPTP, L2TP, IKEv2, and SSTP.
- **Apps 2.0 (One-Click Direct Downloads)** — OS-grouped client catalogue (`Happ`, `Hiddify`, `v2rayNG`, `Karing`, `FlClash`, `v2rayN`, `Streisand`, `V2Box`, `Shadowrocket`, `Clash Verge Rev`, `ClashX Meta`, `Throne`, `NekoBox`, `sing-box`, plus traditional VPN clients `OpenVPN Connect`, `OpenVPN GUI`, `WireGuard`, `AmneziaVPN`, `AmneziaWG`, `Cisco Secure Client`) with a 4-layer direct download engine (instant Layer-0 binaries → 6-hour localStorage cache → live GitHub Latest Release API with CPU architecture detection → verified build-time fallbacks), an **All Versions & Details Modal** (`#app-modal`), smart protocol-aware hiding of unused VPN apps, optional `githubProxy` mirror support, and `npm run sync:apps` link verifier.
- **Themes, i18n & White-Label** — 4 themes (`auroradark`, `amoleddark`, `auroralight`, `rebecca`), EN/FA/RU/ZH with full RTL, custom brand name, optional header logo (`logo`), and dismissible announcement banner (`announcement`) configurable via `install.sh` without rebuilding.
- **PWA-ready & Resilient** — single self-contained `index.html`, zero external requests at runtime, offline cache, error boundaries, ARIA support.

---

## 🚀 Installation on Rebecca

### Option 1: Interactive Automatic Installer (Recommended)

Run the one-line installer on your Rebecca server to install, customize brand information, and reload the service automatically:

```bash
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/Aurora/main/install.sh | sudo bash
```

### Option 2: Manual Download

In **Master Settings → Subscriptions**, drop the latest build at
`/var/lib/rebecca/templates/subscription/index.html`:

```bash
wget -O /var/lib/rebecca/templates/subscription/index.html \
  https://github.com/Ho3einK84/Aurora/releases/latest/download/index.html
```

---

## 📡 Shared Hosting Proxy

Extract `hosting.zip` from the latest release to your web root, and set your panel URL in `config.php`:

```php
'panel_url' => 'https://panel.example.com:8443',
```

---

## 🎨 Customization

- **White-label, Default Theme & Language (No Rebuild Needed)**:
  Edit `window.AURORA_BRAND` JSON literal or `<meta>` tags in `dist/index.html`:
  ```html
  <meta name="aurora-default-theme" content="amoleddark" />
  <meta name="aurora-default-lang" content="fa" />
  <meta name="aurora-server-breakdown" content="true" />
  <script>window.AURORA_BRAND = {"name":"MyVPN","supportUrl":"https://t.me/MySupport","defaultTheme":"amoleddark","defaultLang":"fa","logo":"","announcement":"","serverBreakdown":true,"githubProxy":""};</script>
  ```
  Or run:
  ```bash
  sudo bash install.sh --brand "MyVPN" --support "https://t.me/MySupport" --lang fa --theme amoleddark --server-breakdown 1 --github-proxy "https://gh.example.com/" --restart
  ```
- **Apps**: Edit `window.AURORA_APPS` in `dist/index.html` or `src/apps.json`, and run `npm run sync:apps` to refresh verified fallback links.

---

## 🛠 Development

```bash
npm ci
npm run sync:apps  # refresh fallbackDownloads & verify all App Store / direct links
npm run build      # → dist/index.html
npm run verify     # build + pongo2 guard + automated tests
npm run serve      # preview at http://localhost:8787
npm run guard      # re-verify directive guard
```

---

## 📄 License

MIT
