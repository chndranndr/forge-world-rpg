# Handover issue 1

Tanggal: 2 November 2026, Asia/Jakarta  
Issue: [AI-driven emergent story, dynamic quests, session-scoped OptMem, and reliable tool calling](https://github.com/chndranndr/forge-world-rpg/issues/1)

## Tujuan dan kondisi saat ini

Audit implementasi phase 0 sampai 3 terhadap acceptance criteria issue, perbaiki celah, lalu lanjutkan phase berikutnya dalam irisan yang dapat diuji. **Pekerjaan belum selesai.** Jangan menandai phase 0 sampai 3 atau epic sebagai selesai berdasarkan hasil tes saat ini. Phase 4 sampai 8 belum diaudit atau diimplementasikan sebagai bagian dari pekerjaan ini.

Working tree sudah memiliki banyak perubahan dan file baru yang belum di-commit sebelum audit ini dimulai. Perubahan itu mencakup implementasi backend, migrasi, UI, dan tes. Pertahankan semuanya. Jangan menjalankan reset, checkout, clean, atau menghapus file tersebut tanpa menelusuri kepemilikannya. Periksa `git status --short` dan diff sebelum mengedit. Dokumen ini bukan klaim bahwa semua perubahan working tree dibuat dalam sesi audit ini.

Ikuti `AGENTS.md`, [README.md](README.md), bagian terkait [prd.md](prd.md), dan [backend_agent_Implementation_plan.md](backend_agent_Implementation_plan.md). Arsitektur tetap React, TypeScript, Vite, Node.js lokal, dan SQLite. SQLite adalah sumber data utama. Gunakan origin `http://127.0.0.1:5173` dan backend loopback. Jangan mengekspos layanan ke LAN atau mengubah batas jaringan tanpa instruksi yang sesuai.

## Status phase 0 sampai 3

### Phase 0: baseline

Fixture bernama dan laporan baseline tersedia di `scripts/upgrade-phase-zero.mjs`, `tests/upgrade-baseline.test.mjs`, dan file `.audit/phase01-*`. Baseline offline memakai provider fixture; penggunaan token dan latency fixture bukan ukuran provider nyata. Sampel live sebelum perubahan terbatas dan tidak mencakup seluruh metrik yang diminta. Inventaris migrasi pada bagian baseline di rencana backend menggambarkan kondisi historis schema v5. Kode saat ini memakai schema v10. Tabel `session_start_requests` dipertahankan bila ada dan dibuat ulang kosong dengan peringatan bila hilang. Tabel ini belum dipakai untuk membuat sesi secara idempoten. Buat inventaris kondisi terkini dan laporan metrik lengkap sebelum menutup gate.

### Phase 1: output dan tool

Kontrak narrator bersama, validasi Zod, tool dengan batas, retry terbatas, dan pencatatan penggunaan sudah ada. Tes adapter offline membuktikan serialisasi adapter yang dipin, bukan kompatibilitas model live.

Perubahan pada audit ini:

- `server/turn.ts` menyensor API key aktif dari pesan dan body error sebelum menyimpan diagnostik. Dua tes regresi di `tests/upgrade-runtime.test.mjs` gagal sebelum perbaikan dan lulus setelahnya.
- `server/agent/runtime.ts` mengenali penolakan Gemini yang secara eksplisit menyebut kompleksitas schema. Fallback sekali tetap memakai provider dan model yang sama, hanya pada permintaan pertama sebelum tool dieksekusi. Respons Gemini HTTP 400 `INVALID_ARGUMENT` generik dengan bentuk persis yang teramati pada probe sintetis juga dapat memicu satu fallback. Respons generik itu tidak membuktikan penyebabnya; error kredensial dengan detail tidak memicu pengecualian ini.
- `server/agent/context.ts` menjelaskan bahwa semua respons boleh memiliki nol sampai tiga pilihan. Efektivitas perubahan instruksi ini pada provider live belum terbukti.

Smoke live memakai database sementara dan model yang ditentukan oleh `scripts/upgrade-provider-smoke.mjs`. Gemini `gemini-2.5-flash` menolak schema dengan pesan terlalu banyak states. Setelah perbaikan, satu opening berhasil di-commit melalui fallback, tetapi movement berikutnya gagal. Run lain menghabiskan dua repair karena terlalu banyak pilihan. Smoke terakhir menerima HTTP 429 dari Gemini. OpenRouter `google/gemini-3.8-flash` mengembalikan HTTP 400 `INVALID_ARGUMENT` pada opening tanpa bukti yang cukup untuk menyimpulkan penyebabnya. Kedua gate live masih terbuka. Jangan mengulang panggilan terus-menerus saat provider membatasi akses, dan jangan mengubah provider atau model secara diam-diam.

### Phase 2: story seed

Pembuatan draft dari premis, mode Emergent, Guided, dan Directed, serta snapshot seed sudah ada. `src/components/GameEditor.tsx` kini menampilkan field seed untuk dunia yang sudah memiliki seed. Perubahan tetap melalui draft editor dan alur simpan yang ada. Memilih Emergent langsung menghapus goals dan milestones dari draft; tensions tetap ada. Peringatan ditampilkan, tetapi interaksi, simpan, dan perilaku tersebut belum diverifikasi lewat browser. Pengujian terdahulu memeriksa snapshot sesi dan validasi seed, bukan kontrol baru ini.

### Phase 3: quest

Lifecycle quest, evaluasi kondisi, reward sekali saja, penyimpanan, isolasi sesi, dan beberapa kasus backup/import sudah ada. Sebanyak 38 tes quest terfokus lulus pada audit ini. Stage quest mendukung gerbang bercabang yang bertemu kembali, tetapi narrative beats terpisah belum dimodelkan atau dibuktikan.

Celah yang masih ada:

- Proposal narrator hanya diterima ketika NPC yang dipilih server menawarkan quest. Aksi, janji, atau konflik tanpa tawaran NPC belum dapat menghasilkan proposal.
- Ledger saat ini khusus event quest. Event dunia umum seperti kematian NPC atau pengkhianatan belum memiliki bentuk event generik yang diminta issue.
- Sebuah `state_committed` dicatat untuk setiap turn, termasuk tanpa perubahan state. Jangan menganggap event itu sebagai bukti bahwa suatu aksi tertentu menyebabkan quest. Rancang asal proposal yang terikat pada aksi pemain yang tervalidasi, berada pada sesi dan run yang sama, serta dapat direplay. Perjelas visibility fakta dan semantik objective yang sudah terpenuhi sebelum quest diterima.

## Verifikasi terakhir

- Hasil historis `npm.cmd run doctor` setelah audit awal adalah 329 tes lulus, typecheck dan format lulus, dan build client serta server berhasil. Hasil itu bukan verifikasi untuk checkout saat ini.
- `node --test --test-concurrency=1 tests/server-db.test.mjs` lulus 32 tes pada 2 November 2026. Tiga tes memakai database sementara untuk memeriksa pembukaan v10 tanpa tabel receipt, pelestarian receipt melalui backup/restore, dan upgrade v9 ke v10.
- `npm.cmd run doctor` pada pemeriksaan terakhir gagal pada empat error TypeScript di `shared/validation.ts:2770-2771` dan `shared/validation.ts:2898-2899`. Tahap tes dan build tidak dijalankan oleh perintah itu.
- `node --test --test-concurrency=1 tests/agent-framework.test.mjs tests/upgrade-runtime.test.mjs` lulus 41 tes setelah perubahan fallback dan kontrak narrator. Ini pengujian offline, bukan bukti keberhasilan provider live.
- `graphify update .` selesai setelah perubahan kode. Ikuti aturan graphify di `AGENTS.md` sebelum pencarian kode berikutnya.
- Live provider dan UI belum memenuhi gate. Tes offline dan build tidak membuktikan kualitas narasi atau keberhasilan provider live.

## Browser

Browser Use gagal membuka `http://127.0.0.1:5173`. Respons terakhir menyatakan bahwa izin tersimpan atau managed policy memblokir origin dan melarang workaround lewat browser atau alamat lain. Pengguna menunjukkan screenshot bahwa default Browsing sudah **Always allow**. Jangan menyatakan pengguna menolak prompt atau menyalahkan pengaturan default; penyebab pastinya belum diketahui. Lanjutkan pekerjaan yang dapat diverifikasi tanpa browser. Verifikasi UI tetap terbuka sampai akses yang sah tersedia.

## Langkah berikutnya

1. Lanjutkan audit phase 0 sampai 3 berdasarkan setiap acceptance criterion di issue. Catat bukti, celah, dan status secara terpisah; jangan menganggap checklist di `.audit/issue-1-audit-2026-11-02.todo.md` sudah lengkap.
2. Setelah batas provider memungkinkan, selidiki OpenRouter HTTP 400 dan ulangi smoke dengan model dan provider yang sama. Catat semua percobaan, penggunaan yang diketahui, dan kegagalan. Jangan menampilkan atau menyimpan credential dalam laporan.
3. Rancang dan implementasikan proposal quest tanpa NPC beserta provenance aksi, validasi referensi dan visibility, atomic commit, idempotensi, replay, dan tes lintas sesi. Tetap pertahankan quest sebagai proposal sampai pemain menerimanya.
4. Tambahkan event dunia yang tervalidasi dan tes migrasi, replay, backup, serta isolasi. Tinjau kembali narrative beats dan reconvergence terhadap kriteria phase 3.
5. Lanjutkan phase 4 sampai 8 dalam irisan teruji sesuai issue setelah dependensi dan gate yang relevan terpenuhi. Jangan mengklaim implementasi phase berikutnya sudah ada tanpa memeriksanya.
6. Jalankan tes terfokus, `npm.cmd run doctor`, `graphify update .` setelah perubahan kode, dan review diff. Verifikasi UI saat akses browser sah tersedia.

Jejak keputusan sesi ini ada di [.audit/issue-1-audit-2026-11-02.tsv](.audit/issue-1-audit-2026-11-02.tsv). Jejak sebelumnya ada di [.audit/issue-1-continuation.tsv](.audit/issue-1-continuation.tsv). Timestamp awal `00:00` pada jejak sesi ini adalah placeholder dan sudah dikoreksi oleh baris berikutnya.

## Pembaruan status (17 November 2026)

Catatan §1–§6 di atas adalah handover historis per 2 November 2026. Kondisi terkini sejak commit `bacf64b` dan Wave 1 pemulihan Issue #1:

- **Schema & format terkini:** SQLite kini pada `SCHEMA_VERSION = 13` (`session_start_requests`/`session_start_results` aktif untuk idempotency start sesi, `world_events` v12 untuk event ter-commit, dan kolom diagnostik `ai_requests` v13), sedangkan export save mendukung `fworld-save` v1–v4 dan `PortableQuestSave` v1–v5.
- **Model default & baseline:** Model default Gemini diganti menjadi `gemini-4-hydrogen`; `scripts/upgrade-phase-zero.mjs` dan `tests/upgrade-baseline.test.mjs` kini mencakup 10 skenario deterministik termasuk konflik quest nyata, cabang hero/kriminal/redemption, kegagalan/repair/retry, serta persentil latency `p50`/`p95`.
- **Verifikasi Wave 1 & Wave 2 (17 November 2026):** `npm.cmd run doctor` (`433/433` tes, typecheck, Prettier, builds), `npm.cmd run eval`, dan `graphify update .` lulus pada commit `6e45599`. Laporan baseline offline terbaru tersimpan di `.audit/phase0-baseline-2026-11-17.json` (`10` kasus, `25` run, `22` request, `1` failed run, `3` repair, `p50=0.24ms`, `p95=0.356ms`, `pricing.status="unavailable"`). Setelah perbaikan fallback schema-complexity OpenRouter (`server/agent/runtime.ts` `primaryErrorDetail`, `server/turn.ts` limit `4_000` char, dan tes regresi di `tests/agent-framework.test.mjs`), smoke live terbaru (`.audit/phase1-live-smoke-2026-11-17.json`) memverifikasi **OpenRouter (`google/gemini-3.8-flash`) `VERIFIED`** (`8/8` langkah sukses dalam `9806ms`: `opening` `structured` `3642/212/3854` token dengan `2314` cached input token, dan `movement` memicu `legacy_fallback` satu kali setelah `provider_incompatible` lalu komit ke `loc:morroc`), sedangkan **Gemini langsung (`gemini-4-hydrogen`) masih `NOT VERIFIED`** (`opening` timeout `59989ms` setelah kegagalan HTTP 503 `UNAVAILABLE` sebelumnya). Smoke tambahan dengan override `--gemini-model gemini-3.8-flash` (`.audit/phase1-live-smoke-2026-11-17-gemini-3.8-flash.json`) kembali memverifikasi OpenRouter `VERIFIED` (`13482ms`) dan menunjukkan Gemini `gemini-3.8-flash` sukses pada `opening` (`structured`, `3641/262/3903` token, `2314` cached), tetapi `movement` gagal HTTP `503 UNAVAILABLE` saat repair setelah `domain_rejected` (`NOT VERIFIED`).
- **Gate terbuka:** Lihat status terbaru tiap kriteria pada [docs/issue-1-recovery/overview.md](docs/issue-1-recovery/overview.md) dan [docs/issue-1-recovery/phase-0.md](docs/issue-1-recovery/phase-0.md)..[phase-3.md](docs/issue-1-recovery/phase-3.md). Smoke live provider yang stabil dan Phase 4–8 tetap pending.

## Pembaruan status (7 Desember 2026)

Bagian di atas adalah catatan historis. Kalimat "Phase 4 sampai 8 belum diaudit atau diimplementasikan" di §Tujuan sudah tidak berlaku. Kondisi pada `master` @ `9312b7e`:

- **Schema:** `SCHEMA_VERSION = 14`. `ai_requests.kind` mencakup `narrative_director` dan `memory_compress`.
- **Phase 4 (Narrative Director):** diimplementasikan di `shared/narrative-director.ts`, `server/narrative-director.ts`, dan `server/narrative-director-storage.ts`, lalu dipanggil dari `server/turn.ts` (`enqueueDirectorPostCommit`). Status per kriteria ada di [phase-4.md](docs/issue-1-recovery/phase-4.md).
- **Phase 5 (OptMem):** diimplementasikan di `shared/optmem.ts`, `server/memory-storage.ts`, dan `server/memory-maintenance.ts`. Status per kriteria ada di [phase-5.md](docs/issue-1-recovery/phase-5.md).
- **Phase 6–8:** belum dimulai. Catatan prasyarat yang sudah tersedia ada di [phase-6.md](docs/issue-1-recovery/phase-6.md) dan [phase-7.md](docs/issue-1-recovery/phase-7.md).
- **Verifikasi offline pada 7 Desember 2026:**
  - typecheck dan build lulus;
  - `tests/narrative-director.test.mjs` dan `tests/optmem-memory.test.mjs` lulus 13/13;
  - suite penuh sempat lulus 437/438. `tests/dynamic-npc.test.mjs` sekali gagal di level file saat dijalankan paralel, tetapi lulus 12/12 bila dijalankan sendiri dan tidak terulang dalam dua run penuh berikutnya. Di run itu banyak Vite server test bentrok di port websocket tetap 24678. Semua Vite server di `tests/` sekarang memakai `hmr: false, ws: false`, sehingga bentrok itu hilang. Tidak ada bukti bahwa bentrok ini penyebab kegagalan tersebut, jadi kegagalan itu tercatat sebagai flake yang belum terjelaskan;
  - `npm.cmd run doctor` lulus: typecheck, Prettier, 447/447 tes, dan build. `.claude/` ditambahkan ke `.prettierignore`.
- **Belum ada verifikasi live** untuk Phase 4 dan 5: belum ada uji agency dengan model sungguhan dan belum ada benchmark kompresi.
- **Live smoke Phase 1:** artefak yang tersimpan di `.audit/` mencatat OpenRouter `VERIFIED` dan Gemini-direct `NOT VERIFIED`. Klaim di `phase-1.md` bahwa `gemini-4-hydrogen` lulus 8 langkah tidak punya artefak tersimpan, jadi 1-A5 tetap terbuka.
- **Issue #1:** centang Phase 4 dan 5 diperbarui pada 7 Desember 2026 berdasarkan test offline. Centang Phase 2 dan 3 di issue lebih longgar daripada status PARTIAL di `phase-2.md` dan `phase-3.md`; lihat [overview](docs/issue-1-recovery/overview.md#issue-checkbox-reconciliation).

## Pembaruan 3-T4 (7 Desember 2026)

- **Kebocoran privasi:** prosa proposal quest sudah tertutup sejak 16 November. Klaim sebaliknya di `overview.md` keliru dan sudah dikoreksi. Prompt proposal sekarang hanya menyebut NPC yang sudah dikenal pemain atau yang namanya muncul di aksi atau narasi turn ini (`playerKnownNpcIds`).
- **Grounding bukti:** setiap proposal wajib mengutip aksi pemain yang di-commit pada turn yang sama. Pencocokan dilakukan setelah normalisasi huruf besar/kecil, spasi, dan tanda kutip. Kutipan dicek di `runQuestProposal`; kalau tidak cocok, masuk repair. Kalau repair habis dan kutipan masih tidak cocok, proposal dibuang dan turn tetap di-commit. Kutipan dicek lagi di `compileQuestProposal`; kalau gagal, error `UNGROUNDED_PROPOSAL`. Hasilnya disimpan di `provenance.grounds`. Ini sitasi bukti, bukan entailment semantik. Detail ada di [phase-3.md](docs/issue-1-recovery/phase-3.md).
- **Verifikasi offline:** `npm.cmd run doctor` lulus 459/459 dan `npm.cmd run eval` lulus. Belum ada uji dengan model live.

## Flake backup SQLite (7 Desember 2026)

- **Gejala:** test `populated synthetic v… migration` di `tests/server-db.test.mjs` kadang gagal di run penuh dengan `ERR_SQLITE_ERROR`, `errcode: 0`, "not an error". Kalau file itu dijalankan sendiri, lulus.
- **Penyebab:** bug Node [nodejs/node#66760](https://github.com/nodejs/node/issues/66760), yang masih ada di Node 24.15. Kalau langkah pertama `backup()` dari `node:sqlite` mendapat `SQLITE_BUSY` atau `SQLITE_LOCKED`, Node langsung menolak dengan errcode 0, tidak mencoba ulang. Ini juga bisa terjadi di aplikasi: `backupTo` berjalan di threadpool, sementara thread utama bisa membuka transaksi tulis di koneksi yang sama.
- **Perbaikan:** `backupSqlite` di `server/db.ts` mencoba ulang `backup()` maksimal 5 kali untuk errcode 0, BUSY, dan LOCKED. Error lain langsung dilempar. Fungsi ini dipakai oleh `backupTo` dan `restoreFrom`.
- **Test:** test regresi menahan transaksi tulis di koneksi sumber saat backup dimulai. Tanpa retry, test ini gagal dengan error yang sama persis. `npm.cmd run doctor` lulus 3 kali berturut-turut (465/465).
- **Belum terbukti:** apa persisnya yang memicu BUSY di test migrasi itu sendiri, karena test itu tidak membuka transaksi tulis.

## Phase 6 dan 7 (7 Desember 2026)

Commit `999e68b` di `master`. Semua verifikasi offline; tidak ada panggilan provider.

- **Phase 6:** `ContextPolicy` yang bisa dikonfigurasi lewat `FWORLD_CONTEXT_POLICY` (server gagal start bila tidak valid), flag dan fakta quest-critical selalu dikirim sesuai scope, telemetri developer di `GET /api/sessions/:id/telemetry` (404 kecuali `FWORLD_DEV_TELEMETRY=on`). Tes baru: `tests/context-scaling.test.mjs`, `tests/knowledge-scope.test.mjs`, plus tambahan di `agent-framework`, `quest-domain`, `upgrade-runtime`, `upgrade-api`. Detail di [phase-6.md](docs/issue-1-recovery/phase-6.md).
- **Phase 7:** jurnal quest berkelompok dan tab Rekap (`server/quest-journal.ts`, `GET /api/sessions/:id/recap`, `src/components/StoryRecapPanel.tsx`). Tes baru: `tests/journal-consistency.test.mjs`, `tests/persistence-roundtrip.test.mjs`. Smoke browser pada instance loopback sekali pakai, tanpa turn AI, di desktop dan mobile dengan keyboard. Detail di [phase-7.md](docs/issue-1-recovery/phase-7.md).
- **Masih terbuka:** 6.5, 6.8, 6.9, 6.12 (butuh run provider resmi dan rubrik recall); 7.1 dan 7.6 (butuh model live); 7.7 (kontrak `questIntent` sudah ada dan teruji offline; perlu cek bahwa model live benar-benar mengisinya); 7.4 dan 7.9 (smoke alur lengkap).

## 3-T2 event ledger (7 Desember 2026)

- Deskripsi lama 3-T2 ("asal quest dari aksi non-NPC") tertukar dengan 3-T4, yang sudah selesai. 3-T2 adalah ledger event dunia.
- Event per run sekarang versi 2 dengan `outcomes` bertipe yang diturunkan dari selisih state yang di-commit: lokasi, lifecycle NPC, relasi, atribut, resource, item, flag, dan status quest. Tiap outcome punya visibilitas `player` atau `system`; flag dan NPC yang belum pernah dilihat pemain selalu `system`.
- Save lama dengan event v1 tetap bisa di-import. Run yang gagal tidak menulis event.
- Belum: janji dan konflik sebagai tipe event sendiri (sengaja, karena itu label buatan model), dan actor event masih selalu pemain.

## 3-T5 beats dan cabang (8 Desember 2026)

- Deskripsi lama ("narrative beats belum dimodelkan") keliru: beat Director sudah ada sejak Phase 4. Yang kurang hanya bukti bahwa cabang quest dan beat bekerja bersama.
- Tes runtime baru memainkan dua cabang eksklusif dari satu game: beat bersama muncul di kedua jalur setelah quest selesai, beat khusus cabang hanya di jalurnya, dan definisi serta beat identik di kedua jalur. Tidak ada perubahan kode produk.
- Batasan: dependensi beat selalu all-of; beat untuk cabang yang tidak dipilih tetap `proposed` dan memakan satu dari 4 slot sampai Director membuangnya.

## 2-T3 stats dan item dari seed (8 Desember 2026)

- Seed sekarang boleh mengusulkan maksimal 4 atribut, 3 resource, dan 4 item awal. Ketiganya jadi definisi biasa (`attr-N`, `res-N`, `item-N`) plus inventori awal, dan lolos `validateDefinition` serta `validatePlayability`.
- Nilai di luar rentang dipotong ke rentang; bentuk salah, nama ganda, dan daftar kelebihan ditolak. Kandidat lama tanpa field ini tetap terbaca dengan daftar kosong.
- Lorebook tidak dihasilkan seed; itu tetap referensi pack eksternal.
- Belum diverifikasi: apakah model sungguhan mengusulkan stats yang koheren.

## 3-A7 rollback (8 Desember 2026)

- Tidak ada commit dengan schema v10 (histori lompat dari v5 `4b0cf6b` ke v12 `afff81c`), jadi binary v10 tidak bisa dibangun ulang. Rollback dibuktikan dengan binary v12 asli.
- Jalankan sekali di worktree scratchpad `afff81c` (node_modules lewat junction): kode v12 membuat DB berisi game, sesi, dan receipt start, lalu `backupTo()`. HEAD membuka DB live dan migrasi ke v14. Kode v12 menolak DB v14 (`SCHEMA_VERSION`, "lebih baru dari dukungan 12"), lalu membaca backup-nya: save identik dan receipt memutar ulang sesi yang sama. Worktree sudah dihapus.
- Bug ditemukan dan diperbaiki: constructor `GameDatabase` yang gagal (schema lebih baru atau migrasi gagal) tidak menutup handle SQLite, sehingga di Windows file tetap terkunci dan tidak bisa diganti dengan backup selama server hidup.
- Tes baru: DB schema lebih baru ditolak tanpa diubah, dan migrasi yang gagal di tengah tidak meninggalkan tabel atau versi baru.
- Snapshot otomatis (disetujui pengguna): sebelum migrasi in-place, DB lama disalin ke `<db>.pre-v<N>.sqlite` lewat `VACUUM INTO`. Satu salinan per versi asal, diperbarui setiap percobaan. Kalau salinan gagal, migrasi tidak jalan dan DB tidak berubah. Restore yang di-stage tidak membuat snapshot, karena backup sumbernya sudah jadi jalan kembali. Nama file tercakup `*.sqlite` di `.gitignore`.
- Untuk DB pengguna yang masih v10: build ini akan membuat `fworld.sqlite.pre-v10.sqlite` di samping DB saat pertama dibuka. Itu file yang dipakai kalau perlu kembali; jangan dihapus sebelum v14 terbukti stabil.
