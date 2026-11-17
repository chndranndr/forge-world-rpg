# Fworld

Aplikasi cerita RPG pribadi dengan frontend React + TypeScript + Vite dan backend Node.js lokal. Backend memakai SQLite untuk save, session, history, run, dan ledger penggunaan AI. Kebutuhan produk ada di [prd.md](prd.md); batas arsitektur dan acceptance ada di [rencana backend](backend_agent_Implementation_plan.md).

Antarmuka production mengikuti arah visual `mockups/`, tanpa mengadopsi simulasi AI atau gameplay prototipe.

## Menjalankan

Gunakan Node.js 24.13.x sesuai `.nvmrc`. Setup dependency dari lockfile:

```powershell
npm.cmd run setup
```

Untuk development, jalankan dua terminal dari folder proyek:

```powershell
npm.cmd run dev:server
```

```powershell
npm.cmd run dev
```

Buka `http://127.0.0.1:5173`. Vite meneruskan `/api` ke backend `http://127.0.0.1:3001`. Jangan ganti ke `localhost`; browser menyimpan IndexedDB legacy berdasarkan origin.

Untuk membuka aplikasi dari ponsel di jaringan lokal tepercaya, set `server.host` di `vite.config.js` ke `"0.0.0.0"`, lalu akses `http://<IPv4-laptop>:5173`. Izinkan Node.js hanya pada profil Private Windows Firewall. Backend tetap bind ke loopback; saat development, pemeriksaan `Host`/`Origin` hanya mengizinkan origin exact dari alamat IPv4 private lokal pada port 5173. Perangkat lain di jaringan itu juga dapat mengakses aplikasi; jangan gunakan Wi-Fi publik. Browser modern menyediakan Web Crypto `getRandomValues()` pada HTTP LAN untuk membuat ID aksi yang aman. Restart kedua server setelah mengubah konfigurasi.

Untuk menjalankan build lokal:

```powershell
npm.cmd run build
npm.cmd run start
```

Backend menyajikan frontend dan API pada `http://127.0.0.1:5173`. Hentikan server development sebelum menjalankannya karena port harus tersedia dan tidak berpindah otomatis.

## Tampilan

Antarmuka memakai shell gelap bernuansa hutan dengan aksen kuningan: rail navigasi (Perpustakaan, Sesi, Pengaturan), header halaman, aksi `Buat dunia` yang selalu terlihat di perpustakaan, ringkasan sesi terakhir, grid dunia, panggung cerita, dan drawer **Catatan lapangan**. Setiap kartu dunia menampilkan jumlah sesi dan pintasan `Sesi baru`; halaman dunia menyediakan formulir untuk memulai sesi independen dari definisi tersimpan. Settings dan editor memakai sistem gelap yang sama. Rail selebar 248px berubah menjadi bar horizontal pada ≤1199px dan navigasi bawah pada ≤899px.

Panggung cerita memberi label **Adegan N · lokasi** (turn bukan bab) dan memakai judul dunia sebagai judul panggung. Dialog hanya diambil dari turn terakhir; percakapan turn lama tetap ada di riwayat. Kartu dunia memakai enam ilustrasi sampul 3:2 (`coast`, `lantern`, `archive`, `desert`, `mountain`, `rain`) yang dipilih secara deterministik dari genre dan judul.

Token warna, tipografi, spasi, radius, bayangan, dan gerak ada di `src/styles.css`. Font Newsreader, Public Sans, dan IBM Plex Mono dibundel di `src/assets/fonts` dan dideklarasikan lewat `@font-face`. Tekstur kulit memakai `src/assets/leather.svg`; token CSS asli dari desain tidak termasuk dalam distribusi aplikasi.

## Credential dan data

Opsional, buat `.env` dari `.env.example`, lalu isi `GEMINI_API_KEY` dan/atau `OPENROUTER_API_KEY`. File `.env` diabaikan Git. Settings juga bisa menerima atau mengganti API key; backend menyimpannya sebagai `FWORLD_GEMINI_API_KEY` atau `FWORLD_OPENROUTER_API_KEY` di `.env`, dan nilai ini diprioritaskan atas credential environment biasa. Backend hanya mengembalikan status configured; key tidak tersimpan permanen di browser, database game, log, backup, atau export. Request AI nyata memerlukan koneksi internet dan credential provider yang sesuai.

Provider ketiga adalah **OpenAI-compatible** melalui profil AI. Endpoint custom memakai HTTPS, atau HTTP khusus loopback (`localhost`, `127.0.0.1`, `[::1]`) untuk fixture lokal; Base URL wajib memuat prefix API seperti `https://api.example.com/v1` dan tidak boleh berakhir dengan `/chat/completions`. Key endpoint boleh kosong untuk endpoint tanpa autentikasi.

Profil AI menyimpan nama, provider, model, prompt narrator, dan Base URL custom di SQLite; API key disimpan terpisah di `.env` sebagai `FWORLD_AI_KEY_<credentialId>` dan hanya dikembalikan sebagai status configured. Metadata dan key disimpan lewat tombol berbeda. Mengubah nama/model/prompt mempertahankan identitas credential; mengubah provider atau Base URL membuat identitas baru tanpa menyalin key lama. Sesi menyimpan snapshot saat profil dimulai atau diterapkan, jadi mengedit profil tidak mengubah sesi berjalan sampai **Terapkan profil** ditekan; key yang dirotasi pada identitas yang sama dipakai run berikutnya. Profil default sesi baru dipilih di Settings dan baru tersimpan setelah **Simpan pengaturan AI**. Profil tidak ikut template, save JSON, atau export; backup SQLite membawa metadata dan binding tanpa key.

Provider, model, dan prompt sistem narrator diatur melalui Settings. Prompt bawaan dikemas dari `shared/narrator-system-prompt.json`; teks yang diedit menggantikan seluruh prompt bawaan dan dapat dipulihkan kapan saja. Perubahan default global baru disimpan setelah tombol **Simpan pengaturan AI** ditekan, lalu disalin ke sesi baru. Preferensi ukuran teks langsung diterapkan dan disimpan. Prompt sesi aktif tersimpan terpisah di konfigurasi sesi serta ikut save/export; template game tidak membawa prompt. Prompt wajib berisi teks non-whitespace dan dibatasi 8.000 karakter.

**Editor** memuat ringkasan, skenario, pemain, peta dunia, NPC, item, inventaris awal, lorebook, atribut, sumber daya, relasi, dan pratinjau. Bagian dikelompokkan tetapi tetap bebas dipilih. Draft dunia baru belum tersimpan sampai **Simpan dunia** ditekan. Menerapkan template mengganti bidang konten draft dan menghapus bidang opsional yang tidak disertakan template. Mengedit dunia tersimpan memperbarui definisi untuk sesi baru; sesi yang telah dimulai mempertahankan snapshot awal. Perubahan draft harus disimpan sebelum **Mulai sesi baru** aktif di Editor; sesi yang sudah ada dapat dilanjutkan tanpa mengubah progresnya.

Di **Buat dunia**, masukkan premis dan, jika perlu, arahan tambahan. Pilih **Emergent**, **Guided**, atau **Directed**, lalu buat dan tinjau draft sebelum membukanya di editor. Tujuan dan tonggak merupakan arahan naratif, bukan kewajiban pemain. Membuat ulang draft tidak menyimpan dunia atau mengubah sesi yang sudah ada. Premis, mode, dan arahan tersimpan bersama snapshot skenario setelah dunia disimpan dan sesi dimulai.

Seed **Emergent** tidak memiliki tujuan atau tonggak terencana. Saat membaca template atau save lama, aplikasi mengabaikan tujuan dan tonggak yang tersimpan pada seed Emergent.

Pembuatan draft memakai profil AI default atau provider dan model default yang dikonfigurasi di server. Setiap generasi mengirim satu permintaan provider, dengan batas 8.192 token output dan waktu 45 detik. Penggunaan dan biaya generasi draft belum dicatat dalam ledger AI.

Untuk request OpenRouter `google/gemini-*`, provider dipin ke `google-ai-studio` tanpa fallback agar signature reasoning tetap pada endpoint yang sama selama lanjutan tool. Jika endpoint itu tidak tersedia, run gagal alih-alih berpindah ke provider Google lain.

Uji koneksi memakai prompt singkat yang independen dari prompt narrator dan tidak memvalidasi ukuran context cerita. Prompt narrator terhitung dalam batas input narrator 512.000 karakter dan sekitar 128.000 token; katalog id/nama relasi selalu dikirim agar target `RELATIONSHIP_CHANGE` valid, nilai relasi hanya dikirim untuk lawan bicara aktif, sedangkan detail NPC lain tersedia lewat tool. Jika context wajib masih terlalu besar, run berhenti sebelum memanggil provider dan menampilkan `CONTEXT_TOO_LARGE` beserta ukuran aktual dan batasnya, tanpa mengubah save. Mengubah prompt dapat memengaruhi perilaku narrator, tetapi engine dan API tetap memvalidasi perubahan state secara deterministik. Kegagalan run yang tak terduga mencatat ID session/run, jenis aksi, provider/model jika tersedia, tipe/kode error, dan status HTTP di terminal backend tanpa mencatat prompt, isi respons, atau credential. Restart backend setelah perubahan kode server; server development tidak memuat ulang handler yang sudah berjalan.

Langkah tool dibatasi 4.096 token output; jawaban akhir dan perbaikan memakai 8.192 token karena provider Gemini menghitung reasoning tersembunyi di dalam batas output. Jalur tool-heavy yang gagal dapat memakai satu permintaan perbaikan keempat. Batas ini berlaku per permintaan, bukan sebagai batas token agregat atau biaya provider.

### Runtime agen dan cache konteks

Narator dijalankan melalui modul internal di `server/agent/`. `context.ts` membangun konteks dan memisahkan snapshot stabil (game termasuk katalog id/nama relasi, scenario, player) dari konteks dinamis (aksi, state, history, lore terpilih); `knowledge.ts` memuat history, peta, lore, dan ringkasan dari SQLite; `harness.ts` memiliki empat tool tetap serta validasi domain; `runtime.ts` menegakkan batas 60 detik, tiga panggilan model awal, dan batas keras empat permintaan provider per run; perbaikan memakai sisa anggaran (maksimal dua) dan tidak pernah membawa tool. Pada panggilan terakhir rangkaian awal definisi tool dihapus dari request (bukan hanya `tool_choice: none`) karena provider seperti Google AI Studio tetap memanggil tool saat `tool_choice` diabaikan dalam lanjutan tool, sehingga jawaban akhir tetap dihasilkan. Penolakan setelah anggaran habis tidak memanggil permintaan kelima dan pesan `AI_RESPONSE_INVALID` menyertakan alasan validasi terakhir. Jalur lain tetap maksimal tiga permintaan. Run `opening` membuang `effects` dan `world` sebelum validasi lokal dan tidak menerapkan proposal state. Schema khusus opening juga membuang kedua bidang itu pada structured output. Narasi, pilihan, dan bidang lainnya tetap harus valid; proposal quest bukan null ditolak di luar turn. Run `turn` tetap menolak efek tidak valid. Respons yang ditolak setelah perbaikan dilaporkan sebagai `AI_RESPONSE_INVALID` dengan pesan yang hanya menyebut perbaikan bila perbaikan itu benar-benar dijalankan, dan alasan `output_limit` atau `invalid` mengikuti hasil percobaan terakhir. `gemini-cache.ts` mengelola cache eksplisit Google; permintaan jawaban akhir tanpa tool dikirim uncached agar tidak membuat resource cache kedua, sedangkan permintaan perbaikan tidak memakai cache eksplisit. Tool tetap dieksekusi lokal dan tidak pernah menulis langsung ke database.

Batas waktu narrator menghasilkan `AI_TIMEOUT` dengan anjuran mencoba lagi. Respons yang datang setelah deadline tidak mengubah gameplay. Jika sinyal sudah dibatalkan sebelum run dimulai, pembatalan asli tetap diteruskan. Deadline bersifat kooperatif dan tidak membatasi total tagihan provider.

Gemini dan OpenRouter meminta structured output; profil OpenAI-compatible memakai teks legacy. Jawaban structured memakai objek hasil SDK, lalu divalidasi secara lokal dan secara semantik. Jika objek tidak tersedia atau gagal dibuat, runtime meminta perbaikan dalam batas run, bukan mengambil JSON dari teks respons. Schema opening berbeda dari schema respons turn karena membuang `effects` dan `world`. Instruksi narrator tetap menyertakan schema JSON respons, termasuk untuk prompt kustom, fallback, dan perbaikan. Schema menambah ukuran konteks dan tidak menjamin respons valid.

Penolakan schema-format HTTP 400/422 dapat memicu satu fallback tanpa schema pada permintaan pertama sebelum tool berjalan, tanpa mengganti provider atau model. Untuk Gemini langsung, respons HTTP 400 `INVALID_ARGUMENT` generik dengan bentuk persis yang teramati juga dapat memicu fallback itu. Respons generik tidak membuktikan penyebabnya; jika fallback gagal, run tetap gagal. Error kredensial yang menyertakan detail tidak memicu fallback ini. Fallback ditandai `legacy_fallback`, memakai parser teks dan validasi lokal serta domain yang sama, dan menghabiskan anggaran permintaan yang sama. Trace mencatat mode, klasifikasi validasi dan hasil run; klasifikasi percobaan provider mencakup `provider_incompatible` untuk penolakan yang memicu fallback. Cakupan ledger dan kompatibilitas provider aktual masih memerlukan verifikasi. Check hanya tersedia melalui native tool `run_check` pada turn; bentuk JSON `requiresCheck`/`check_request` tidak didukung.

Reasoning diatur dari **Settings → AI → Reasoning model** (Aktif/Nonaktif) tanpa mengedit `.env` manual. Pilihan ini server-global: `GET /api/ai/reasoning` mengembalikan nilai efektif dan `PUT /api/ai/reasoning` hanya menerima `{ "enabled": boolean }`, lalu menyimpan `FWORLD_AI_REASONING=on` atau `off` di file `.env` backend dan menerapkannya ke proses yang berjalan sehingga run berikutnya memakainya, termasuk permintaan perbaikan. Pengaturan ini tidak mengubah profil AI, model, maupun system prompt sesi. Nilai `off` meminta reasoning serendah yang didukung provider: Gemini 2.5 Flash langsung memakai `thinkingBudget: 0`, Gemini 3 Flash memakai `thinkingLevel` minimal atau low sesuai model, dan Gemini 3 Pro memakai low. Via OpenRouter, Gemini 3 dan GLM-5.3 memakai level rendah yang didukung, Gemini 2.5 Pro tetap memakai default, sedangkan model lainnya menerima permintaan reasoning nonaktif. Ini bukan jaminan model berhenti berpikir: Gemini 3 dan GLM-5.3 tetap melakukan reasoning; Gemini 2.5 Pro, model yang tidak dikenali, dan provider custom (OpenAI-compatible) dapat tetap memakai default. Tanpa nilai, reasoning tetap aktif. Karena `node --env-file` tidak menimpa variabel yang sudah ada, `FWORLD_AI_REASONING` yang diekspor di environment proses tetap menang saat server dimulai ulang; hapus ekspor itu bila ingin nilai tersimpan dari Settings yang berlaku.

Environment `FWORLD_GEMINI_SAFETY=off` mengirim `safetySettings` `BLOCK_NONE` untuk empat kategori yang bisa diatur (harassment, hate speech, sexually explicit, dangerous content) pada provider `gemini` langsung; `HARM_CATEGORY_CIVIC_INTEGRITY` tidak diikutkan karena tidak bisa dimatikan. Ini tidak berlaku untuk model Gemini via OpenRouter, dan blokir kebijakan seperti `PROHIBITED_CONTENT` tetap bisa muncul.

Cache eksplisit hanya aktif jika environment server `FWORLD_GEMINI_CONTEXT_CACHE=explicit`; nilai kosong atau `off` memakai jalur uncached. Hanya model Gemini 2.5/3 langsung yang memenuhi syarat. Resource memakai TTL 300 detik tanpa perpanjangan, handle hanya disimpan di memori proses dan tidak masuk SQLite, save, atau backup, dan maksimal 32 resource aktif per proses. Penolakan pembuatan cache 400/404 dicatat sementara sebagai bypass; kegagalan cache lain menghentikan run dengan `CONTEXT_CACHE_UNAVAILABLE`. Dua ronde tool memakai satu resource; permintaan jawaban akhir tanpa tool sengaja melewati cache dengan alasan `final_answer` agar konfigurasi tool yang berubah tidak membuat resource kedua, dan permintaan perbaikan juga uncached. Trade-off-nya, token input untuk permintaan akhir dan perbaikan tidak mendapat penghematan cache. Respons provider yang dilaporkan tetap menjadi sumber token cache dan reasoning; cache implisit provider tidak dimatikan saat mode `off`.

Jejak runtime dibatasi 128 event dan disimpan di `context_telemetry.trace_json` tanpa prompt, credential, nama resource, atau handle discovery; setiap penolakan validasi mencatat alasannya (maks. 400 karakter) dan panjang teks yang ditolak. Run `AI_RESPONSE_INVALID` menyimpan alasan penolakan terakhir dan respons terakhir yang ditolak di `turns.error_json` (`detail`, `textSample`). Respons dibatasi 65.536 karakter setelah penyensoran; `textSampleTruncated` menandai pemotongan. Respons dapat memuat cerita pribadi dan termasuk dalam backup SQLite. Credential provider yang digunakan dan pola yang mirip credential disensor menjadi `[redacted]`. Kegagalan lain menyimpan `errorName`, `causeCode`, `statusCode`, pesan error (maks. 300 karakter), dan potongan 800 karakter response body provider bila ada. Blokir konten dari provider dilaporkan sebagai `AI_CONTENT_BLOCKED` beserta saran mengganti model/profil atau mengurangi detail adegan. HTTP 503 dari provider dilaporkan sebagai `AI_PROVIDER_UNAVAILABLE`: coba lagi secara manual nanti atau ganti model/profil jika terus terjadi. Log terminal hanya memuat metadata itu tanpa pesan atau cuplikan cerita. Jejak bukan pengganti status run tersimpan: proposal yang divalidasi belum tentu berhasil di-commit. `npm.cmd run eval` menjalankan verifikasi HTTP terisolasi dan protokol Google offline; hasilnya membuktikan integrasi terhadap fixture, bukan cache cloud, kualitas bahasa, atau penghematan biaya nyata.

Gunakan **Settings → Migrasi data IndexedDB** dari origin canonical untuk mengunduh atau mentransfer data lama. Transfer memvalidasi seluruh store, memakai Web Lock, memverifikasi read-back, dan membiarkan IndexedDB lama utuh. Gunakan **Backup backend** untuk backup/pemulihan SQLite. Menghapus cerita menghapus seluruh sesi dan riwayatnya setelah konfirmasi; penghapusan ditolak saat run AI masih aktif. Restore save JSON v1 membuat salinan dengan ID baru; template JSON tetap di alur Create Game.

## NPC dalam sesi

Jika ingin cerita dimulai tanpa NPC, hapus NPC awal di **Editor** sebelum memulai session. Saat karakter player berinteraksi langsung dengan orang baru, narrator dapat mendaftarkannya sebagai NPC pada sesi itu. Sekadar menyebut atau melihat orang tidak cukup untuk membuat NPC.

NPC yang didaftarkan tersimpan bersama sesi dan tidak mengubah template game. Mereka dapat muncul lagi dalam cerita dan tercakup dalam ekspor serta pemulihan save. Tab **Orang** menampilkan karakter yang hadir di adegan saat ini.

NPC yang terikat lokasi hanya hadir di lokasi itu. Pemain yang kembali ke lokasi tersebut menemui NPC itu lagi, kecuali kehadirannya pernah disetel eksplisit absen. Pada turn perjalanan, sapaan langsung kepada NPC di lokasi tujuan sudah dihitung sebagai interaksi di tujuan; sekadar menyebut nama tetap tidak membuka detail atau pengetahuan pribadinya. Efek `NPC_PRESENCE` yang menandai hadir mengikat NPC ke lokasi adegan saat itu, sehingga narator dapat memunculkannya kembali setelah perpindahan lokasi. Untuk itu narator menerima daftar identitas publik (nama dan ID) NPC yang pernah ditemui tetapi sedang di luar adegan; daftar ini tidak memuat detail, pengetahuan pribadi, relasi, atau lokasi, dan tidak membuka tool detail NPC. Instruksi sistem dari server menjelaskan bahwa daftar itu hanya identitas: nama yang disebut tidak membuat NPC hadir, dan `NPC_PRESENCE` `present: true` hanya dikeluarkan bila cerita benar-benar membawa NPC itu masuk ke adegan. Tanpa efek itu, NPC yang tetap terikat di lokasi lain tidak otomatis hadir hanya karena namanya disebut.

Kematian NPC disimpan terpisah dari kehadiran. NPC mati tidak dapat hadir atau menjadi pemberi quest sampai transisi hidup kembali diterapkan. Narator mengusulkan transisi melalui efek terstruktur; engine memvalidasinya sebelum commit. Teks narasi saja tidak mengubah status.

Pada sesi tanpa peta, NPC yang secara eksplisit ditandai absen tidak termasuk peserta adegan dan tidak dapat menjadi pemberi quest. Jika kehadiran tidak ditentukan, perilaku lama tetap berlaku. Setelah kembalinya NPC di-commit, NPC tersebut dapat menjadi pemberi quest pada turn berikutnya.

Quest dapat memakai event interaksi NPC yang dipilih server dan perubahan flag yang telah diterapkan. Signal flag memakai `flag:<id>:true` atau `flag:<id>:false`; ID yang tidak memenuhi batas signal memakai `flag-sha256:<digest>:<nilai>`. Satu run dibatasi 256 signal. Catatan quest yang sudah di-commit dapat ditemukan melalui pencarian memori sesuai akses sesi dan penerima.

Definisi stage quest dapat memakai daftar ID opsional `excludesStageIds` untuk menyatakan stage yang saling meniadakan. Konflik berlaku dua arah meskipun hanya satu stage mencantumkan stage lain. Ketika sebuah stage selesai, stage yang berkonflik dan belum selesai menjadi `skipped`. Jika beberapa stage yang berkonflik memenuhi syarat dalam evaluasi yang sama, urutan stage dalam definisi menentukan stage yang selesai lebih dahulu. Definisi lama tanpa `excludesStageIds` tidak mendapat aturan eksklusi stage baru.

## Format cerita

Pesan narator dan NPC mendukung Markdown untuk paragraf, heading, penekanan, daftar, kutipan, kode, dan tautan. HTML mentah tidak dirender; gambar Markdown hanya menampilkan teks alternatif dan tidak mengambil gambar eksternal. Narasi tampil italic kuning pada panel gelap; teks di antara tanda kutip ganda tampil normal. Pesan pemain dan event sistem tetap teks biasa.

## Format lorebook dan save

SQLite memakai schema v13, termasuk tabel `world_events` untuk event run yang di-commit dan kolom diagnostik ledger `ai_requests`. Database versi sebelumnya dimigrasikan saat dibuka; receipt `session_start_requests` lama dipertahankan. Receipt lama tanpa hasil tersimpan tidak dapat diputar ulang dan menghasilkan `START_RECEIPT_UNAVAILABLE`, bukan membuat sesi baru. Tabel schema yang hilang dapat dibuat ulang, tetapi isinya tidak dipulihkan. Indeks pencarian turunan dibangun ulang dari data yang masih ada.

Permintaan mulai sesi memakai ID permintaan dan fingerprint input. Server menyimpan sesi dan receipt dalam transaksi yang sama; pengulangan dengan ID dan input yang sama mengembalikan hasil tersimpan. ID yang sama dengan input berbeda ditolak. Jika sesi dihapus, hasil receipt tidak lagi tersedia dan pengulangan ditolak. Untuk sesi dari cerita tersimpan, browser menyimpan ID dan digest SHA-256 input yang belum dipastikan di `localStorage`, bukan isi input. Coba lagi dengan pilihan yang sama setelah respons hilang, termasuk setelah menutup tab. Jika pilihan berubah, browser meminta konfirmasi sebelum mengabaikan permintaan lama; tindakan itu dapat membuat sesi baru.

Gunakan origin aman canonical `http://127.0.0.1:5173` dan browser dengan Web Locks, Web Crypto, serta penyimpanan situs yang tersedia. Data browser terikat ke origin; menghapus data situs atau berganti origin menghilangkan ID pending dan dapat menyebabkan sesi duplikat saat mencoba lagi. Jika pembersihan data pending gagal setelah operasi berhasil, hapus data situs secara manual.

Backup backend adalah salinan SQLite, bukan export save JSON portabel. Restore memvalidasi dan memigrasikan salinan staging sebelum mengganti database aktif. Backup mencakup receipt, pack lore, indeks, pin session, history, ringkasan cerita, telemetri konteks, metadata profil AI, binding session, dan data quest. Credential provider berada di luar backup. Memulihkan backup yang dibuat sebelum suatu permintaan menghilangkan riwayat deduplikasi permintaan tersebut; retry setelah restore dapat membuat sesi baru. Periksa sesi dan cadangan sebelum mengulangi permintaan yang hasilnya belum pasti.

`examples/lorebook-prontera.json` adalah pack kecil dengan 21 entri berprosa asli, berlisensi CC0-1.0. `examples/lorebook-game.json` adalah template playable yang merujuk versi pack tersebut. Artikel lore tidak otomatis menjadi NPC playable, item inventory, atau effects. Pemetaan memakai `metadata.actorId` atau `metadata.itemId` yang harus menunjuk definisi game.

Pack memakai `format: "fworld-lorebook"` dan `version: 1`. Header `pack` memiliki `id`, versi publikasi numerik, dan nama. Setiap entri memiliki ID ber-namespace, jenis, nama/alias, summary, body, tags, visibility, metadata, serta provenance. Links memakai ID entri yang sama. `CONNECTED_TO` sudah bidirectional; jangan menambahkan pasangan reverse yang sama. Parent lore boleh menunjuk region atau world tanpa menjadikannya tujuan perjalanan.

Simpan sumber, lisensi, revisi, canon, dan era pada provenance. Gunakan konten asli atau sumber yang izinnya sudah diperiksa. Field lisensi mencatat atribusi, bukan memverifikasi hak penggunaan. Jangan memasukkan credential, executable HTML, atau artikel pihak ketiga tanpa izin.

Import JSON lorebook dibatasi 8 MiB, 5.000 entri, dan 20.000 links. Batas request HTTP juga mencakup envelope JSON. Dry-run hanya memvalidasi. Publikasi bersifat atomic dan versi yang sudah terbit tidak dapat diubah. Import ulang konten identik bersifat idempotent; revisi konten memerlukan nomor versi baru. Tidak ada crawler, wiki ingestion, atau CLI corpus besar.

Di **Editor**, jalankan dry-run pada file JSON, terbitkan versi, lalu ikat versi itu ke game. Pencarian dan preview menampilkan entri sesuai lokasi. Turn narator menggabungkan lore lokal dengan hasil yang cocok dengan aksi sebelum menerapkan batas konteks. Lore ber-metadata `actorId` hanya tersedia saat NPC cocok menjadi principal narator, kecuali entri discovery yang sudah ditemukan. Untuk entri discovery yang belum ditemukan, model menerima ID acak sementara, bukan isi lore. Isi lengkap baru dikirim pada pemanggilan narator berikutnya setelah `DISCOVER_LORE` berhasil di-commit.

Game dan session mengikat `{packId, version}` secara tepat. Session menyimpan pin versi dan peta lokasi saat mulai; perubahan template tidak mengganti pin session aktif. Export dengan event dunia memakai `fworld-save` v4 dan dapat menyertakan data quest. Tanpa event dunia, save dengan data quest memakai v3. Save lama v1 tanpa lore dan v2 dengan lore tetap dapat diimpor, demikian juga v3. Manifest `loreDependencies` berisi versi serta digest, bukan body seluruh pack.

Save JSON dapat diedit dan dipindahkan antarinstalasi. Validasi memeriksa konsistensi data dan referensi yang tersedia, bukan membuktikan asal riwayat atau mencegah perubahan yang dibuat secara sengaja. Riwayat quest lama yang tidak memiliki bukti replay lengkap ditandai `legacy-incomplete`. Bagian event dunia v4 juga ditandai `legacy-incomplete`; tanda ini tidak menjamin cakupan riwayat lengkap.
Bukti replay quest baru menyertakan keadaan sebelum aksi dari session yang tersimpan. Identitas fakta yang pernah tercatat tetap dapat dirujuk setelah fakta dihapus, sementara kondisi keberadaan memakai keadaan saat ini. Jika identitas hanya didukung saksi tanpa riwayat sebelumnya, cakupan replay ditandai `legacy-incomplete`; bukti dalam save yang dapat diedit tidak membuktikan asalnya.
Awal replay quest, dengan atau tanpa opening yang tervalidasi, harus cocok dengan keadaan awal yang direkonstruksi. Jika definisi berubah pada turn pertama (misalnya NPC baru terdaftar) dan definisi awal tidak tersedia, atau bukti lain tidak cocok, cakupan tetap `legacy-incomplete`.

Untuk memindahkan save yang memakai lore, pindahkan juga export JSON setiap versi pack. Install pack terlebih dahulu, lalu restore save. `LORE_DEPENDENCY_MISSING` berarti versi belum tersedia; ketidakcocokan digest ditolak tanpa menulis sebagian save. Jangan mengganti versi yang hilang dengan versi terbaru.

## Perintah

| Tujuan                    | Perintah                 |
| ------------------------- | ------------------------ |
| Setup                     | `npm.cmd run setup`      |
| Frontend development      | `npm.cmd run dev`        |
| Backend development       | `npm.cmd run dev:server` |
| Typecheck dan format      | `npm.cmd run check`      |
| Tes                       | `npm.cmd test`           |
| Verifikasi offline        | `npm.cmd run eval`       |
| Build frontend + server   | `npm.cmd run build`      |
| Jalankan build lokal      | `npm.cmd run start`      |
| Seluruh pemeriksaan lokal | `npm.cmd run doctor`     |

`npm.cmd run doctor` menjalankan typecheck client/server, pemeriksaan format, seluruh tes, serta build frontend dan server. `node:sqlite` pada Node 24.13.x masih mengeluarkan peringatan experimental dari runtime.

## Panduan agen

[AGENTS.md](AGENTS.md) memuat aturan workspace. [.harness/manifest.json](.harness/manifest.json) mencatat capability dan evidence yang tersedia. [implementation_plan.md](implementation_plan.md) adalah catatan historis implementasi UI browser-only; gunakan [backend_agent_Implementation_plan.md](backend_agent_Implementation_plan.md) untuk scope dan acceptance saat ini.
