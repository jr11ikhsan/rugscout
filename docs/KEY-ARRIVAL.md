# KEY ARRIVAL RUNBOOK — RugScout (docs/KEY-ARRIVAL.md)

> Langkah eksak saat kunci Analyst CoinGecko tiba. TIDAK ADA nilai kunci di
> dokumen ini — kunci hanya ada di `.env` lokal (gitignored) dan di email
> Ikhsan. Jangan pernah menulis nilai kunci ke file, log, atau chat.

## 0. Prasyarat

- Kunci Analyst sudah diterima di email hackathon (ichanjr4@gmail.com) dan
  diteruskan ke builder lewat jalur aman (bukan chat).
- Repo `jr11ikhsan/rugscout` sudah di-push sampai commit M1
  ("M1: Megafilter + Top Holders key-ready").

## 1. Isi `.env` (di working copy, JANGAN commit)

```bash
cd ~/workspace/hackathon-long-tail/rugscout
cp .env.example .env   # bila belum ada; bila sudah ada, edit yang ada
```

Isi di `.env` (nilai dari email, ketik/paste langsung di file — jangan lewat chat):

```ini
COINGECKO_ENV=pro
COINGECKO_PRO_API_KEY=<kunci Analyst dari email>
HAS_MEGAFILTER=true
HAS_TOP_HOLDERS=true
```

Verifikasi file TIDAK akan ter-commit (tanpa menampilkan isinya):

```bash
git check-ignore .env && echo ".env ignored OK"
git status --short   # .env TIDAK boleh muncul di sini
```

## 2. Probe — satu panggilan per endpoint (kunci tidak pernah dicetak)

```bash
npm run probe
```

Hasil yang diharapkan bila kunci valid:

```text
[probe] mode=pro — testing Analyst endpoints once each (key value never printed).
megafilter: HTTP 200 — available
top_holders: HTTP 200 — available
[probe] done.
```

- `HTTP 403` pada salah satu endpoint = kunci tidak membuka endpoint itu —
  catat di BUILD-LOG, JANGAN nyalakan flag endpoint tersebut, dan laporkan
  ke agen utama (kemungkinan kunci Demo, bukan Analyst, atau aktivasi belum
  berlaku).
- Timeout (tanpa status HTTP, exit 1) = masalah transport — ulangi sekali
  setelah 5 menit; bila berulang dengan kunci asli, catat sebagai temuan
  (probe dengan kunci dummy pada 4 Des juga timeout 2×30 dtk, sementara
  `curl https://pro-api.coingecko.com/api/v3/ping` menjawab 401 dalam ~1 dtk —
  jadi reachability dasar OK, yang menggantung adalah jalur endpoint
  dengan kunci tak-valid).

## 3. Nyalakan flag + 1 siklus mode pro

```bash
# Hentikan server keyless yang sedang jalan (pola bracket agar tidak match shell sendiri)
pkill -f "cli[.]js serve"; sleep 2
npm run scout   # 1 siklus penuh mode pro; perhatikan baris "[cycle …] mode=pro"
```

Yang harus terlihat di log siklus:

- `mode=pro` dan discovery memakai Megafilter (bukan `new_pools`).
- `credits=…` mulai terhitung (> 0 — mode pro memakai kredit, bukan keyless).
- Bila ada kandidat yang otherwise PASS, ada panggilan Top Holders di log
  (dan baris `top_holders` di `calls_log`).

## 4. Verifikasi dashboard + API

```bash
npm run serve   # biarkan jalan di background untuk hunt lanjutan
curl -s http://localhost:8787/api/status | python3 -m json.tool
```

Periksa:

- `"mode": "pro"`, `"hasMegafilter": true`, `"hasTopHolders": true`.
- `quota.totalCredits` > 0.
- Buka dashboard: badge berubah menjadi `mode: pro`, `Megafilter: ON`,
  `Top Holders: ON`.
- Bila ada token yang lolos Top Holders, kartunya menampilkan tabel
  Top Holders (alamat + persentase + sumber + fetched_at).

## 5. Pantau 1 live PASS

- Biarkan scheduler jalan (5 menit/siklus). Target: 1 token PASS dari feed
  (GT Score ≥ 50, vonis PASS) — catat mint, skor, alasan, dan siklusnya
  di BUILD-LOG, dan pastikan token itu tampil di sorotan PASS dashboard
  (bagian "✅ Passed tokens").
- Bila dalam ~2 jam belum ada PASS, itu BUKAN kegagalan — pool baru
  mayoritas memang FAIL (GT 11–44). Catat jumlah token yang sudah dinilai
  dan lanjutkan hunt; jangan klaim PASS yang belum teramati.

## 6. Commit + push + catat

```bash
git add -A && git status --short   # pastikan .env TIDAK ada di daftar
git commit -m "M1-live: Analyst key verified — Megafilter + Top Holders 200"
git push origin master
git log --oneline -3   # verifikasi SHA lokal
git ls-remote origin master   # verifikasi SHA remote sama
```

Lalu append ke `~/workspace/hackathon-long-tail/BUILD-LOG.md`: hasil probe
(status HTTP kedua endpoint), ringkasan 1 siklus pro (discovered/candidates/
PASS/FAIL/credits), dan SHA commit. Akhiri dengan baris `VONIS PENUTUP:` +
`STATUS: SELESAI` bila seluruh paket siap-submit.

## 7. Bila kunci TIDAK tiba sebelum submit

- Submit tetap jalan dengan mode keyless (produk utuh tanpa kunci).
- Di SUBMISSION.md, status kunci tetap: "form diisi Ikhsan sebelum
  12 Des 23:59 UTC; verifikasi live Megafilter/Top Holders menyusul saat
  kunci tiba" — jujur, bukan klaim.
- Jalur Demo adalah asuransi hidup produk: kunci Analyst berakhir
  31 Des 2026, dan RugScout tetap jalan keyless setelah itu.
