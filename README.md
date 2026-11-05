# Remada Outreach — pengirim malam

Repo ini diisi otomatis oleh `node run.js cloud-setup` di laptop. Jangan diedit manual.

- Laptop (siang) menaruh email yang sudah lu setujui untuk buyer di zona waktu jauh (Amerika, Kanada) ke `queue.enc`, lengkap dengan jam kirimnya.
- GitHub Actions jalan tiap 15 menit pukul 20:07–02:52 WIB. Setiap putaran mengirim **paling banyak satu** email lewat SMTP Hostinger, dan hanya kalau email sebelumnya sudah lewat minimal 10 menit.
- Hasilnya ditulis ke `results.enc`. Besok paginya laptop membacanya, menandai email terkirim, dan mengabari Telegram.
- Follow-up ditahan kalau penerima sudah mengirim email ke inbox sejak email pertama.
- Kedua file terenkripsi (AES-256-GCM). Kuncinya ada di `config.json` laptop (`cloud.key`) dan di secret `QUEUE_KEY`.

Secret yang dibutuhkan: `QUEUE_KEY`, `SMTP_PASS` (password email Hostinger).

Menghentikan semua pengiriman malam: `/pause` di Telegram (berlaku begitu laptop sinkron, ±6 menit, selama laptop menyala), atau matikan workflow di tab **Actions → Kirim email terjadwal → Disable workflow**.
