<div align="center">

# The PaperVault

**A warm, zero-knowledge, post-quantum encrypted personal sanctuary for your diary, notes, voice memos, photo gallery, blog, and an AI companion that knows your story.**

[![Live App](https://img.shields.io/badge/Live_App-thepapervault.vercel.app-8B5A2B?style=for-the-badge)](https://thepapervault.vercel.app)
[![Post-Quantum E2EE](https://img.shields.io/badge/PQC_E2EE-ML--KEM--1024_%2B_AES--256--GCM-2E6F40?style=for-the-badge)](#post-quantum-encryption--security-architecture)
[![Session Security](https://img.shields.io/badge/Session_Guard-DPoP_Device_Binding-1F4E79?style=for-the-badge)](#anti-session-hijacking--account-protection)
[![Performance](https://img.shields.io/badge/Fast_Offline-Serial_PQC_Decrypt_%2B_PWA-6B4C9A?style=for-the-badge)](#progressive-serial-decryption--instant-offline-pwa)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Supabase](https://img.shields.io/badge/Supabase-Auth_%2B_Postgres-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white)](https://supabase.com/)
[![Backblaze B2](https://img.shields.io/badge/Backblaze_B2-10_GB_Encrypted_Vault-D2202F?style=for-the-badge)](https://www.backblaze.com/cloud-storage)

</div>

---

## Overview

**The PaperVault** is a tactile, paper-inspired personal workspace built around a strict zero-knowledge guarantee: **your private thoughts belong only to you**.

Every private diary entry, note, voice memo, folder name, gallery photo, caption, tracker log, AI Companion conversation, and even unsaved browser draft is compressed and optimized **on your device**, then encrypted **client-side in your browser** using **Post-Quantum End-to-End Encryption (`NIST FIPS 203 ML-KEM-1024` + `SHAKE256` + `AES-256-GCM`)** before it ever touches the network or local storage. Neither the server, Supabase, nor Backblaze B2 ever sees your vault passphrase or derived encryption keys.

🔗 **Live Application:** [https://thepapervault.vercel.app](https://thepapervault.vercel.app)

---

## Key Features

### 1. Private & Anonymous Community Diary

- **Post-Quantum Zero-Knowledge Entries**: Title, body, mood, word count, saved weekday, exact local save time, voice memo references, and attached song metadata are bundled, losslessly compressed (`Deflate-Raw`), and encrypted with `ML-KEM-1024` + `AES-256-GCM` before storage.
- **Day, Time & Word Count Metadata**: Saving or editing any diary entry automatically records its weekday, local save time, and word count (stored inside the encrypted payload for private entries so zero metadata leaks to the server) and displays them cleanly on each entry card.
- **Encrypted Voice Notes & Opt-In Live Transcription**: Record voice memos directly into diary entries with pause/resume support, inline playback, and optional real-time word-by-word transcription + chunked Groq Whisper transcription (`/api/voice-transcribe`) for long recordings. Toggle **`Transcribe: On / Off`** directly inside the recording bar—when **Off**, audio is strictly encrypted client-side and never sent to any AI or API. Existing voice clips can be re-transcribed anytime while in **editing mode**.
- **Rich Text, Inline Media & Handwriting OCR**: Paste image links on their own line to render inline previews alongside sanitized Markdown formatting, or extract text from photos of handwritten pages via Groq Vision OCR over post-quantum encrypted transport (`/api/handwriting-ocr`).
- **Music Soundtracks**: Search and attach 30-second song previews via iTunes Search to capture the soundtrack of a memory.
- **Nested Folders**: Organize entries into multi-level nested folders (`parent_id`), with folder names encrypted client-side.
- **Anonymous Community Sharing ("Notes from Strangers")**: Optionally publish selected diary entries anonymously to the community feed (backed by both Supabase and Backblaze B2 `db/_community/public_diary_entries.json` with author IDs stripped for anonymity) while keeping your private entries strictly locked.
- **One-Click Export**: Export your decrypted diary archive to a clean `.txt` file at any time.

### 2. End-to-End Encrypted Notes

- **Studio Sheet & Scrapbook Layout**: Capture quick thoughts, reminders, voice notes, and long-form notes with full Markdown preview, Handwriting-to-Text OCR, and opt-in live + chunked voice transcription (with saved-clip re-transcribe available in editing mode).
- **Adaptive Responsive Toolbar**: Clean, scrollbar-free icon-only toolbar controls on mobile and tablet viewports, with full descriptive labels (`Photo`, `Link`, `Handwriting`, `Voice`, etc.) on desktop.
- **Encrypted Tags & Subfolders**: Filter by nested folders, search across titles/content/tags, and sort by newest, oldest, recently edited, or title.
- **Optimized & Encrypted Attachments**: Attached images (up to 15 MB raw, auto-optimized to WebP) and voice notes are encrypted in-browser (`encryptBlob`) into `PVQ2` post-quantum binary `.bin` blobs with strict owner-only access.

### 3. Organized & Encrypted Photo Gallery

- **Source-Aware Sections (`All Photos`, `Gallery`, `Notes`, `Diary`)**:
  - **All Photos**: Unified view across every photo in your vault.
  - **Gallery**: Dedicated space for direct gallery uploads where you can create custom encrypted folders and nested subfolders (`gallery-folders.bin`).
  - **Notes**: Mirrors your Notes folder hierarchy and automatically filters out directories that have no photos.
  - **Diary**: Flat chronological stream of photos attached to private diary entries.
- **Serial Viewport-Aware Photo Decryption**: Gallery captions, source metadata, and encrypted image binaries decrypt serially (one at a time, newest and currently visible photos first via `IntersectionObserver` + priority queue), keeping scrolling smooth instead of spiking CPU with dozens of parallel decapsulations.
- **Minimal Popout Uploader**: Add photos (up to 15 MB raw) with a live preview, optional encrypted caption, and target folder selection from a compact `+ Add Photo` menu.
- **On-Device WebP Optimization + Post-Quantum Binary Encryption**: Every JPEG, PNG, or WebP photo is automatically resized (≤ 1920px) and compressed to WebP (`0.84` quality) on-device before being encrypted into an `application/octet-stream` `PVQ2` binary blob with a fresh `ML-KEM-1024` encapsulation and 96-bit IV (animated GIFs remain untouched).

### 4. Community Blog (Backed by Backblaze B2 + Supabase)

- **Public Publishing**: Write and publish Markdown blog posts with optimized WebP cover photos, tags, and song previews.
- **Threaded Discussions & Voting**: Readers can like posts, leave nested multi-level replies, and upvote/downvote comments.
- **Resilient Community Storage**: Blog posts (`blog_posts`), comments (`blog_comments`), likes (`blog_likes`), and comment votes (`comment_votes`) are synced to Backblaze B2 (`db/_community/*.json`) with strict author ownership checks (`user_id === user.id`), so publishing and discussions continue seamlessly even if Supabase hits free-tier limits.

### 5. AI Companion (_Inkwell_), Vision OCR & Opt-In Voice Transcription — Powered Exclusively by Groq

- **Privacy-Preserving Context**: When you chat with _Inkwell_, your browser decrypts only the date range and sources (`Diary + Blog`, `Diary only`, or `Blog only`) you explicitly choose to share for that turn. No other part of the app scans user content—Handwriting OCR (`/api/handwriting-ocr`) and Voice Transcription (`/api/voice-transcribe`) only run when you explicitly invoke them (and Voice Transcription honors your strict `Transcribe: Off` opt-out).
- **Post-Quantum Hybrid Transport Encryption (v3)**: Companion prompts, selected context, chat history, OCR images, voice audio chunks, and streamed replies are wrapped in an application-layer `ML-KEM-1024 + Ephemeral ECDH P-256 + HKDF-SHA-512 + SHA3-512 + AES-256-GCM` authenticated envelope between the browser and server—protecting in-transit payloads even against harvest-now-decrypt-later adversaries.
- **Chunked Long-Recording Voice Transcription**: Long voice recordings are split cleanly in-browser into overlapping audio chunks (`src/lib/voice-transcription-utils.ts`), encrypted with PQ hybrid v3 transport, transcribed in parallel via Groq Whisper (`whisper-large-v3-turbo` with `whisper-large-v3` fallback), and stitched seamlessly without duplicate boundary words.
- **Dynamic Groq Model Auto-Discovery**: Queries Groq's live `/v1/models` catalog with self-healing fallback across active chat and vision models (e.g., `qwen/qwen3.8-27b`, `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `meta-llama/llama-4-scout-17b-16e-instruct`).
- **Time-Aware Conversations & Encrypted History**: Every message includes your browser's local timestamp for natural pacing, streams token-by-token, and saves encrypted conversation titles and messages to Backblaze B2 and Supabase.
- **Automatic 30-Day Inactivity Cleanup**: Any conversation thread (`chat_sessions` and `chat_messages`) inactive for **30 days** is automatically purged from both Backblaze B2 and Supabase.
- **Zero Data Retention (ZDR)**: Groq API calls run with Zero Data Retention enabled—your prompts and recordings are never stored or used to train models (see [Groq's privacy policy](https://groq.com) for details).

### 6. Home Sanctuary & Personal Trackers

- **Instant Streaks, Heatmap & Community Counter**: Entry counts, writing streaks, and the full-year activity heatmap render immediately from entry dates while private word counts decrypt progressively newest-first in the background (`src/lib/diary-metrics.ts`).
- **Goals Tracker (E2EE)**: Track goals across `Daily`, `This week`, `This month`, and `Long-term` horizons with 25% progress increments and completion filters.
- **Mood Tracker (E2EE)**: Log daily mood check-ins (`Heavy`, `Uneasy`, `Steady`, `Warm`, `Radiant`) with notes and visualize emotional trends on an interactive area chart.

---

## Progressive Serial Decryption & Instant Offline PWA

Because every item uses full `NIST FIPS 203 ML-KEM-1024` post-quantum decapsulation, decrypting hundreds of items in one blocking `Promise.all` spikes CPU and delays startup—especially offline or on mobile devices. The PaperVault eliminates this bottleneck across **both online and offline modes**:

- **Most-Recent-First Serial Engine (`src/lib/progressive-decrypt.ts`)**:
  - Sorts records strictly most-recent-first, resolves already-cached items (`peekCachedDecryptedText`) in 0ms, and decrypts only the newest immediate slice (e.g., top 4–8 entries or latest chat messages) right away so the page opens instantaneously.
  - Older records continue decrypting **strictly serially (one at a time)**, yielding to the browser event loop between items so scrolling, typing, and navigation stay responsive at 60fps.
  - **On-Demand Priority Bumping**: Clicking an older entry or note before its turn arrives promotes it immediately to the front of the serial queue.
  - **Zero-Residue Lock Abort**: Locking the vault (`papervault:vault-locked`) immediately aborts all active text and media decryption queues so no stale plaintext can ever be written after lock.
- **Instant Offline PWA Launch (`public/sw.js` & `src/lib/offline-supabase.ts`)**:
  - Service worker (`papervault-core-v4`) precaches `/` and `/app`, serves all static JS/CSS/font/image assets `CacheFirst`, returns the cached app shell immediately (<5ms) when offline, and races network navigations against a 900ms timeout on slow/flaky networks while refreshing in the background.
  - Offline auth (`getSession`) and vault metadata boot short-circuit immediately from local cache when offline (even if the cached JWT expired while offline), without waiting on doomed token-refresh network timeouts.
  - IndexedDB reads serve local ciphertext immediately on cold start while silently revalidating in the background when online, and the sync watchdog runs lazily only when queued offline edits exist (zero idle polling).
- **Automated Supabase Keep-Alive**: A scheduled GitHub Actions workflow (`.github/workflows/keep-alive.yml`) pings the Supabase REST/Auth endpoints twice weekly using the modern `sb_publishable_...` key and commits `.keepalive` with `[skip ci]` so free-tier projects never pause due to inactivity.

---

## Space Supercharger: Pre-Encryption Compression & Photo Optimization

Because encrypted ciphertext looks like high-entropy random noise, storage providers cannot compress data _after_ encryption. The PaperVault optimizes data **in your browser right before encryption**:

1. **Lossless Text Compression (`Deflate-Raw`)**:
   - Inside `encryptText(key, plaintext)` (`src/lib/crypto.ts`), any text payload ≥ 120 bytes is compressed using the browser's native `CompressionStream("deflate-raw")`.
   - If the compressed payload is smaller than raw UTF-8 bytes, it is prefixed with a 2-byte magic header (`[0x00, 0x5A]`) prior to post-quantum encryption.
   - `decryptText` automatically detects the header and decompresses via `DecompressionStream("deflate-raw")`, remaining **100% backward-compatible** with all earlier uncompressed and legacy `v1` entries.
   - Reduces diary, note, folder, tracker, and AI Companion chat sizes by **50%–70%**.
2. **Smart On-Device Photo Optimization (`WebP`)**:
   - Inside `encryptBlob(key, blob)` and blog media uploads, JPEG, PNG, and WebP photos are rendered to an offscreen canvas (`maxDimension: 1920px`) and encoded as `image/webp` at `0.84` quality before encryption.
   - Already-small images stay untouched if re-encoding wouldn't save space; animated `image/gif` files are preserved verbatim.
   - Reduces photo storage footprint by **75%–90%** while supporting raw camera uploads up to **15 MB**.

---

## Post-Quantum Encryption & Security Architecture

The PaperVault enforces a strict **browser trust boundary**. All vault cryptography runs exclusively on-device using `@noble/post-quantum`, `@noble/hashes`, and the native **Web Crypto API** (`window.crypto.subtle`), with full backward compatibility for existing legacy `AES-256-GCM` (`v1`) vaults and ciphertexts.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                          BROWSER (TRUST BOUNDARY)                            │
│                                                                              │
│  Vault Passphrase                                                            │
│        │                                                                     │
│        ├──► PBKDF2-HMAC-SHA512 (310k, verifier_salt) + SHA3-512 ──► Verifier │
│        │    (Checked via constant-time comparison + lockout protection)      │
│        │                                                                     │
│        └──► PBKDF2-HMAC-SHA512 (310k, pq2_ kdf_salt) ──► SHAKE256 KDF        │
│                   │                                                          │
│                   ▼                                                          │
│        ML-KEM-1024 Keypair (FIPS 203 Level 5) + PQ Master Secret (RAM only)  │
│                   │                                                          │
│        ┌──────────┴──────────┐                                               │
│        ▼                     ▼                                               │
│  Deflate-Raw Text      WebP Image Opt. / Opus Voice Blob                     │
│   Compression          (<=1920px, q=0.84)                                    │
│        │                     │                                               │
│        └──────────┬──────────┘                                               │
│                   ▼                                                          │
│     Per-Item ML-KEM-1024 Encapsulation + SHAKE256 Key + AES-256-GCM (AAD)    │
│        (Decrypted progressively: most-recent-first, strictly serially)       │
│                   │                                                          │
│     ┌─────────────┼──────────────┬──────────────┬──────────────┐             │
│     ▼             ▼              ▼              ▼              ▼             │
│  ┌──────┐     ┌───────┐     ┌─────────┐    ┌─────────┐   ┌──────────┐        │
│  │Diary │     │ Notes │     │ Gallery │    │Companion│   │Trackers &│        │
│  │& Mic │     │ & Mic │     │  Blobs  │    │  Chats  │   │  Drafts  │        │
│  └──┬───┘     └───┬───┘     └────┬────┘    └────┬────┘   └────┬─────┘        │
└─────┼─────────────┼──────────────┼──────────────┼─────────────┼──────────────┘
      │ pq2: / PVQ2 │ pq2: / PVQ2  │ PVQ2 .bin    │ PQ-v3 Env.  │ pq2: / PVQ2
      │             │              │              │             │
      ▼  Every API call signed with non-extractable ECDSA P-256 X-PV-DPoP proof
┌──────────────────────────────────────────────────────────────────────────────┐
│     HARDENED API LAYER (DPoP Anti-Hijack Guard + Cross-Site Origin Guard)    │
│  • /api/storage-proxy  ──► Backblaze B2 (AWS4-HMAC-SHA256) + Supabase Mirror │
│  • /api/companion-stream, /api/handwriting-ocr & /api/voice-transcribe       │
│      ──► PQ Hybrid v3 Envelope + Groq ZDR (Opt-in only for OCR/Voice)        │
└──────────────────────────────────────────────────────────────────────────────┘
```

### Cryptographic Specifications

| Layer | Primitive / Mechanism | Details |
| :--- | :--- | :--- |
| **Key Derivation (PQ-V2)** | `PBKDF2-HMAC-SHA512` + `SHAKE256` | `310,000` rounds with separate 256-bit `pq2_` CSPRNG salts (`kdf_salt` and `verifier_salt`), deriving deterministic `ML-KEM-1024` seeds and PQ master secrets. Fully backward-compatible with legacy `250k` `PBKDF2-HMAC-SHA256` vaults. |
| **Post-Quantum KEM** | `NIST FIPS 203 ML-KEM-1024` | NIST Security Level 5 (1568-byte public key / 1568-byte ciphertext / 3168-byte secret key). Fresh per-item encapsulation mixed via `SHAKE256` with the vault PQ master secret and 96-bit IV (`pq2:`, `e2ee:pq2:`, and `PVQ2` binary headers). |
| **Symmetric Cipher** | `AES-256-GCM` | 256-bit per-item derived key, fresh 96-bit CSPRNG IV, 128-bit authentication tag, and Additional Authenticated Data (AAD) binding. |
| **Hybrid PQ Transport (v3)** | `ML-KEM-1024` + `ECDH P-256` + `HKDF-SHA-512` | Application-layer authenticated transport for `/api/companion-stream`, `/api/handwriting-ocr`, and `/api/voice-transcribe` (`src/lib/companion-transport.ts`) with a 5-minute anti-replay window and per-chunk AES-256-GCM stream encryption. |
| **Passphrase & Recovery** | `SHA3-512` + Constant-Time Check | Constant-time verifier comparison (`timingSafeEqualStr`), progressive server-backed unlock lockout, encrypted Recovery Key, and Security Questions recovery flow. |
| **Proxy Object Signing** | `AWS4-HMAC-SHA256` + Domain-Separated HMAC | Keeps Backblaze B2 credentials server-only (`src/lib/b2-storage.ts`), serves media through short-lived domain-separated HMAC-SHA256 proxy URLs, and blocks internal system paths (`_vault_lockout/`, `_security_questions/`). |

### Zero-Residue Vault Lock & Auto-Lock

When the vault is locked manually, auto-locks after 15 minutes of inactivity, or the tab closes, **zero** unlock keys or decrypted contents remain in memory or on screen:

- **In-Memory Key Zeroization**: All `ML-KEM-1024` secret bytes and PQ master keys are overwritten with zeros immediately on lock, failed unlock attempts, failed passphrase changes, page unload (`pagehide`/`beforeunload`), and unmount.
- **Race-Condition & Serial Queue Cancellation**: A lock generation counter and global `papervault:vault-locked` abort controller immediately cancel any in-flight serial text/media decryption or delayed recovery-key enrollment so nothing can repopulate state after lock triggers.
- **Wall-Clock Sleep-Safe Auto-Lock**: Inactivity is checked against wall-clock elapsed time on a 15-second heartbeat as well as tab focus and visibility return, ensuring waking a sleeping laptop locks the vault instead of resetting the idle timer.
- **Cross-Tab Lock Sync**: Locking the vault in one tab immediately locks all other open tabs via `BroadcastChannel`.
- **Complete Memory, Media & UI Wipe**: Locking wipes the React Query cache (`queryClient.clear()`), in-memory table cache, signed URL cache, decrypted offline Blob URLs, cached Companion transport keys, active microphone hardware streams and voice buffers, and all sensitive form fields (passphrases, recovery codes, and security answers).

### Anti-Session-Hijacking & Account Protection

Every authenticated API route (`/api/storage-proxy`, `/api/companion-stream`, `/api/handwriting-ocr`, `/api/voice-transcribe`) enforces multi-layered session security (`src/lib/session-binding.ts` and `src/lib/session-security.ts`):

- **Device-Bound Proof of Possession (`X-PV-DPoP`)**: Each browser generates a non-extractable ECDSA P-256 device key stored locally in IndexedDB and attaches a fresh signed proof to every API request binding the HTTP method (`htm`), URL path (`htu`), timestamp (`iat`), single-use ID (`jti`), and SHA-256 hash of the active Bearer token (`ath`).
- **Stolen-Token & Replay Detection**: The server enforces strict JWT expiration, rejects replayed `jti` proofs, binds each session to its device JWK thumbprint and browser family, and automatically revokes the session if a stolen Bearer token is replayed from another device or client. When detected, the browser immediately locks the vault, clears device binding keys, and signs out across all tabs.
- **Immediate Single-Session & Global All-Device Revocation**: Signing out immediately revokes the active session server-side (`action=session-revoke`). Security Settings also includes a one-click **"Sign out on all devices & revoke sessions"** button.
- **Defense-in-Depth Hardening**: Cross-site API blocking via `Sec-Fetch-Site` and `Origin` validation, cryptographic fresh-authentication enforcement for Security Settings verification, strict `http:`/`https:` link & plain-text paste sanitization in `RichEditor`, HTML-escaped security alert emails, and hardened response headers (`CSP` with `frame-src 'none'` and `worker-src 'self'`, `HSTS`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).

### What Is Encrypted?

- **Diary (Private)**: Title, content, mood, word count, saved weekday & time, attached music metadata, voice memos (`.bin`), and folder names (`diary_folders`).
- **Notes**: Title, content, tags, attached image binaries (`.bin`), voice memos (`.bin`), and folder names (`note_folders`).
- **Gallery**: Photo binaries (`.bin`), captions, custom folder hierarchies (`gallery-folders.bin`), and unsaved caption drafts.
- **Companion**: Session titles (`title_iv`), user messages, assistant responses, and input drafts (auto-deleted after 30 days of inactivity).
- **Home Trackers & Drafts**: All Goals Tracker items, Mood Tracker check-ins (`vault-trackers.bin`), unsaved text drafts (`useBrowserDraft`), and paused voice recording caches.

---

## Tech Stack

| Category | Technology |
| :--- | :--- |
| **Framework & Routing** | [React 19](https://react.dev), [TanStack Start](https://tanstack.com/start) & [TanStack Router](https://tanstack.com/router) (file-based SSR/SPA routing), Custom Offline PWA Service Worker (`public/sw.js`) |
| **State & Offline Sync** | [TanStack Query v5](https://tanstack.com/query) + Progressive Serial Decryption Engine (`src/lib/progressive-decrypt.ts`) + IndexedDB Encrypted Cache & Lazy Sync Queue (`src/lib/offline-supabase.ts`) |
| **Styling, UI & Fonts** | [Tailwind CSS v4](https://tailwindcss.com), [Radix UI](https://www.radix-ui.com), [Lucide Icons](https://lucide.dev), Self-Hosted `@fontsource` Typography |
| **Post-Quantum Cryptography** | [`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum) (`ML-KEM-1024`), [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) (`SHAKE256`, `SHA3-512`), Browser **Web Crypto API** (`PBKDF2-SHA512`, `AES-256-GCM`, `ECDH`/`ECDSA P-256`), **Compression Streams API** (`Deflate-Raw`), Canvas WebP Optimizer |
| **Primary Cloud Vault** | [Backblaze B2](https://www.backblaze.com/cloud-storage) (S3-compatible object storage via zero-dependency Web Crypto `AWS4-HMAC-SHA256` in `src/lib/b2-storage.ts`) |
| **Auth & Mirror Database** | [Supabase](https://supabase.com) (PostgreSQL, Row-Level Security, Email Auth, Modern `sb_publishable_`/`sb_secret_` API Keys, `vault_keys`, `profiles`, and `/api/storage-proxy`) |
| **AI Companion, OCR & Whisper** | [Groq API](https://groq.com) (Dynamic model auto-discovery across chat, vision OCR, and Whisper audio transcription via `/api/companion-stream`, `/api/handwriting-ocr`, and `/api/voice-transcribe`, Zero Data Retention) |
| **Charts & Markdown** | [Recharts](https://recharts.org), `react-markdown`, `remark-gfm` |

---

## Local Development & Unit Tests

```bash
# Install dependencies
npm install

# Start the development server on http://localhost:3000
npm run dev

# Type-check & production build
npm run build

# Lint codebase
npm run lint

# Run cryptography, progressive decryption, voice transcription, Supabase key safety, PQ transport, and session security tests
npx tsx --test \
  src/lib/crypto.test.ts \
  src/lib/progressive-decrypt.test.ts \
  src/lib/voice-transcription-utils.test.ts \
  src/lib/supabase-fetch.test.ts \
  src/lib/companion-transport.test.ts \
  src/lib/session-security.test.ts
```

---

## Environment Variables

Copy `.env.example` to `.env` for local development or configure them in your hosting provider (Vercel, etc.). PaperVault uses Supabase's modern **`sb_publishable_...`** and **`sb_secret_...`** API keys (ready for Supabase's January 2027 legacy JWT key deprecation) with opaque-key fetch hardening (`src/lib/supabase-fetch.ts`):

```bash
# Supabase (Authentication, vault_keys, profiles & mirror storage)
VITE_SUPABASE_URL="https://<project>.supabase.co"
VITE_SUPABASE_PUBLISHABLE_KEY="sb_publishable_<your-publishable-key>"
VITE_SUPABASE_PROJECT_ID="<project-id>"
SUPABASE_URL="https://<project>.supabase.co"
SUPABASE_PUBLISHABLE_KEY="sb_publishable_<your-publishable-key>"
SUPABASE_SECRET_KEY="sb_secret_<your-secret-key>"
SUPABASE_PROJECT_ID="<project-id>"

# AI Companion, Handwriting Vision OCR & Opt-In Voice Transcription (Server-side only — Groq exclusive)
GROQ_API_KEY="<groq-api-key>"

# Backblaze B2 (10 GB Free S3-Compatible Encrypted Storage — Server-side only)
B2_BUCKET_NAME="papervault-private"
B2_ENDPOINT="s3.us-east-005.backblazeb2.com"
B2_KEY_ID="<backblaze-keyID>"
B2_APPLICATION_KEY="<backblaze-applicationKey>"

# Optional: Security Alert Emails (Server-side only)
RESEND_API_KEY="<resend-api-key>"
RESEND_FROM_EMAIL="security@yourdomain.com"
EMAIL_WEBHOOK_URL=""

# Optional: Direct Postgres connection string (Drizzle tooling)
DATABASE_URL=""
```

> **Note for GitHub Actions Keep-Alive**: Save `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`) in **Repository Settings → Secrets and variables → Actions**, and enable **Read and write permissions** under **Settings → Actions → General → Workflow permissions** so `.github/workflows/keep-alive.yml` can commit `.keepalive`.

---

## License

Private personal project. All rights reserved.
