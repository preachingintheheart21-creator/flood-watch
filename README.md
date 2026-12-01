# FLOOD WATCH — IoT Flood Monitoring & Early Warning

Aplikasi pemantauan tinggi muka air berbasis tiga node ESP32 (hulu, tengah, hilir). Data dikirim melalui MQTT HiveMQ, diproses oleh backend Node.js/Express, disimpan ke Firebase Realtime Database, lalu ditampilkan pada dashboard web melalui REST API dan Server-Sent Events (SSE).

> Paket ini adalah fondasi implementasi. Integrasi layanan eksternal tetap harus diuji menggunakan kredensial, koordinat, firmware, dan perangkat yang sebenarnya. Jangan gunakan sebagai satu-satunya dasar keputusan evakuasi sebelum melewati pengujian lapangan dan validasi SOP bersama pihak berwenang.

## 1. Isi paket

```text
flood-watch-iot/
├── server.js                  # MQTT, Firebase, API, SSE, WhatsApp, Web Push
├── package.json
├── .env.example               # Template konfigurasi; salin menjadi .env
├── README.md
└── public/
    ├── index.html             # Dashboard responsif
    ├── sw.js                  # Service worker / PWA / push
    ├── manifest.webmanifest
    ├── icon-192.png
    ├── icon-512.png
    └── apple-touch-icon.png
```

## 2. Persyaratan

- Node.js 18 atau lebih baru (karena backend menggunakan `fetch` bawaan Node.js).
- Akun Firebase dengan Realtime Database.
- Cluster HiveMQ Cloud dengan koneksi TLS.
- ESP32 dan firmware yang mengirim payload sesuai format pada bagian 5.
- Fonnte dan VAPID hanya diperlukan jika fitur WhatsApp dan Web Push digunakan.

## 3. Instalasi lokal

1. Ekstrak ZIP dan buka folder `flood-watch-iot` di VS Code.
2. Buka terminal pada folder proyek.
3. Salin `.env.example` menjadi `.env`.
   - Windows PowerShell: `Copy-Item .env.example .env`
   - Windows CMD: `copy .env.example .env`
4. Isi konfigurasi Firebase, HiveMQ, dan API key. Jangan mengunggah `.env` ke GitHub atau membagikannya.
5. Install dependensi: `npm install`.
6. Jalankan backend: `npm start`.
7. Buka `http://localhost:3000`.

Jika konfigurasi Firebase atau MQTT belum benar, backend akan menampilkan pesan kesalahan pada terminal. Dashboard tidak dapat menerima data sensor tanpa koneksi backend dan layanan yang sesuai.

## 4. Konfigurasi Firebase

Buat Firebase Realtime Database dan service account pada Firebase Console. Masukkan JSON service account ke `FIREBASE_SERVICE_ACCOUNT` sebagai satu baris, lalu isi `FIREBASE_DB_URL` sesuai URL database.

Struktur data yang digunakan:

```text
nodes/
  NODE-1/ { nama, lokasi: { lat, lng } }
  NODE-2/ { nama, lokasi: { lat, lng } }
  NODE-3/ { nama, lokasi: { lat, lng } }
latest/{NODE-ID}/                 # Data terbaru per node
readings/{NODE-ID}/{pushId}/      # Riwayat pengukuran
  { ts, seq, tinggi, jarak, status, zona_mati, relay }
events/{pushId}/                  # Perubahan status dan hasil pengiriman notifikasi
push/{subscriptionHash}/          # Langganan Web Push
 evakuasi/{id}/                   # Lokasi evakuasi
```

Contoh metadata satu node:

```json
{
  "nama": "Sensor Hulu",
  "lokasi": { "lat": -3.000000, "lng": 102.000000 }
}
```

Koordinat di atas hanya contoh format, **bukan koordinat lokasi proyek**. Ganti dengan latitude dan longitude hasil pengukuran lapangan. Node tanpa koordinat valid tidak akan muncul sebagai marker peta.

Backend memakai Firebase Admin SDK. Aturan database dapat menolak akses langsung dari klien yang tidak terautentikasi; jangan membuka seluruh database untuk publik hanya agar dashboard berfungsi.

## 5. Format MQTT ESP32

Topik default:

```text
banjir/NODE-1/data
banjir/NODE-2/data
banjir/NODE-3/data
```

Contoh payload JSON:

```json
{
  "id": "NODE-1",
  "tinggi_air_cm": 18.6,
  "jarak_cm": 81.4,
  "status": "NORMAL",
  "zona_mati": false,
  "relay": false,
  "rtc_valid": true,
  "sd_status": "AKTIF",
  "wifi_status": "TERHUBUNG",
  "suhu_rtc": 28.5,
  "seq": 105,
  "waktu": "2026-11-28 17:00:00"
}
```

Ketentuan:

- `id` harus `NODE-1`, `NODE-2`, atau `NODE-3` dan harus cocok dengan ID di topik MQTT.
- `tinggi_air_cm` harus angka 0–1000.
- `status` harus `NORMAL`, `WASPADA`, `SIAGA`, atau `BAHAYA`.
- `seq` sebaiknya berupa bilangan bulat yang terus bertambah untuk penghitungan Packet Delivery Ratio (PDR). Pesan MQTT QoS 1 yang terduplikasi dengan `seq` sama akan diabaikan.
- Backend menggunakan waktu penerimaan server sebagai timestamp utama; `waktu` perangkat disimpan sebagai informasi tambahan.
- Ambang status pada firmware harus konsisten dengan `BATAS_WASPADA`, `BATAS_SIAGA`, dan `BATAS_BAHAYA`. Backend tidak mengganti perhitungan status dari firmware, kecuali `zona_mati=true` dipaksa menjadi `BAHAYA`.

## 6. Variabel `.env`

| Variabel | Keterangan |
|---|---|
| `PORT` | Port web/API, default 3000 |
| `MQTT_URL`, `MQTT_USER`, `MQTT_PASS` | Kredensial HiveMQ TLS |
| `MQTT_TOPIC` | Pola topik, default `banjir/+/data` |
| `FIREBASE_DB_URL` | URL Firebase RTDB |
| `FIREBASE_SERVICE_ACCOUNT` | JSON service account satu baris |
| `API_KEY` | Secret acak minimal 24 karakter untuk ekspor CSV; disarankan 32 byte acak |
| `OFFLINE_MENIT` | Node dinyatakan offline setelah tidak mengirim data selama nilai ini |
| `RETENSI_HARI` | Retensi riwayat; pembersihan berkala maksimum 2.000 record lama per node tiap eksekusi |
| `BATAS_WASPADA`, `BATAS_SIAGA`, `BATAS_BAHAYA` | Batas tampilan grafik (cm), harus berurutan naik |
| `FONNTE_TOKEN`, `WA_TARGETS` | Opsional untuk WhatsApp |
| `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT` | Opsional untuk Web Push |
| `CORS_ORIGINS` | Opsional, daftar origin frontend terpisah koma bila frontend di-host berbeda |

Buat API key kuat:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Buat pasangan VAPID:

```bash
npx web-push generate-vapid-keys
```

Web Push memerlukan HTTPS pada deployment (localhost dapat digunakan untuk pengembangan). Jangan pernah menaruh private key VAPID, service account, Fonnte token, atau API key admin di frontend.

## 7. Halaman dashboard

- **Dashboard:** ringkasan status, titik online, tinggi air tertinggi, laju kenaikan, peta sensor, peringatan, dan grafik.
- **Stasiun Pemantau:** tabel kondisi tiga node dan kesehatan RTC/SD/Wi-Fi serta PDR.
- **Peringatan & Notifikasi:** riwayat transisi status dan kontrol langganan Web Push.
- **Data & Analitik:** grafik 1 jam, 24 jam, 7 hari; statistik ringkas; ekspor CSV.
- **Lokasi Evakuasi:** marker dan daftar lokasi yang disimpan pada `evakuasi/`.
- **Status Sistem:** status API, MQTT, SSE, konfigurasi ambang, lama backend aktif, dan ringkasan node.

## 8. API

| Method | Endpoint | Keterangan |
|---|---|---|
| GET | `/api/health` | Status backend/MQTT dan konfigurasi non-rahasia |
| GET | `/api/nodes` | Data terakhir node |
| GET | `/api/nodes/:id/readings?range=1j` | Riwayat teragregasi; range `1j`, `24j`, `7h` |
| GET | `/api/events?limit=50` | Riwayat perubahan status |
| GET | `/api/evakuasi` | Daftar titik evakuasi |
| GET | `/api/stream` | SSE real-time |
| GET | `/api/export/:id.csv` | Ekspor CSV dengan header `x-api-key` |
| GET | `/api/push/key` | Kunci publik VAPID |
| POST | `/api/push/subscribe` | Simpan langganan browser |
| POST | `/api/push/unsubscribe` | Hapus langganan browser |

API key ekspor bukan sistem login/role management. Dashboard saat ini belum menyediakan manajemen pengguna atau editor konfigurasi dari browser. Untuk deployment publik, tambahkan autentikasi admin (misalnya Firebase Authentication), otorisasi per role, HTTPS, pembatasan akses API, dan audit log.

## 9. Pemeriksaan dan uji lapangan

1. Pastikan setiap node memiliki ID unik dan topik MQTT yang sesuai.
2. Bandingkan tinggi air sensor dengan penggaris pada beberapa titik (misalnya 5, 10, 20, 30, 40, 60, 80 cm). Lakukan pengulangan dan hitung error/MAE/RMSE.
3. Uji status di sekitar setiap ambang dan pastikan status firmware konsisten dengan SOP.
4. Catat minimal 30 sampel latensi dari sensor sampai dashboard.
5. Uji koneksi terputus, node offline, pemulihan koneksi, backend restart, dan sensor gagal.
6. Verifikasi notifikasi WhatsApp/Web Push dari perangkat nyata; catat waktu kirim dan penerimaan.
7. Uji koordinat sensor dan lokasi evakuasi di lapangan. Pastikan titik dan rute evakuasi telah divalidasi pihak setempat.
8. Uji ekspor CSV dengan API key dan pastikan isi file benar.

## 10. Catatan keselamatan dan batasan

- Tidak ada model AI/prediksi genangan pada paket ini. Dashboard menampilkan data sensor dan aturan status yang dikirim firmware.
- Tidak ada peta heatmap risiko atau simulasi genangan karena belum ada data spasial/hidrologi dan model tervalidasi.
- Lokasi sensor dan evakuasi wajib diisi berdasarkan koordinat sebenarnya.
- Mode TLS MQTT memverifikasi sertifikat (`rejectUnauthorized: true`). Jangan menurunkan verifikasi sertifikat untuk deployment.
- Notifikasi bergantung pada internet dan layanan pihak ketiga; sediakan alarm lokal dan prosedur manual sebagai cadangan.
- Data PDR berbasis `seq` adalah estimasi kehilangan paket yang diamati backend; validasi dengan pencatatan eksperimen dan pertimbangkan restart perangkat.
- Pembersihan riwayat dijalankan berkala dan membatasi penghapusan per node per eksekusi; lakukan backup Firebase sebelum retensi produksi.

## 11. Troubleshooting singkat

- `FIREBASE_SERVICE_ACCOUNT bukan JSON valid`: tempel JSON service account satu baris, pastikan newline private key di-escape sebagai `\\n`.
- `MQTT_URL belum diisi`: isi host HiveMQ Cloud lengkap dengan skema `mqtts://` dan port TLS.
- Node tidak muncul: periksa topik, ID di payload, JSON, rentang `tinggi_air_cm`, serta status yang dikirim.
- Node tidak ada di peta: isi `nodes/NODE-x/lokasi/lat` dan `lng` dengan koordinat valid.
- Web Push gagal: gunakan HTTPS, izinkan notifikasi di browser, dan isi pasangan VAPID yang cocok.
- WhatsApp tidak terkirim: periksa token Fonnte, format nomor tujuan, kuota/akun layanan, dan log terminal.
