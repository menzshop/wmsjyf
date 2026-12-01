// ============================================================================
// STOCK OPNAME (SO): bandingkan hasil SO dengan stok sistem, lalu (setelah dikonfirmasi) terapkan.
// Modul ini hanya berisi logika. Rute HTTP-nya ada di server.js.
//
// Alur:
//   1. bandingkan()  : baca file SO, cocokkan dengan stok sistem, simpan sebagai SESI (status MENUNGGU).
//                      TIDAK ada stok yang diubah.
//   2. terapkan()    : stok sistem ditimpa sesuai angka SO (hanya kolom stok; HPP barang lama tidak disentuh).
//      batalkan()    : sesi dibatalkan, stok tidak berubah.
// ============================================================================

const STATUS = {
  SESUAI: 'SESUAI',
  KURANG: 'KURANG',                       // stok SO < stok sistem
  LEBIH: 'LEBIH',                         // stok SO > stok sistem
  HANYA_DI_SO: 'HANYA_DI_SO',             // SKU ada di file SO, belum ada di sistem (akan dibuat sebagai barang baru)
  TIDAK_ADA_DI_FILE: 'TIDAK_ADA_DI_FILE'  // SKU ada di sistem (stok > 0) tapi tidak ada di file SO (hanya ditandai, tidak diubah)
};

const kunciSku = s => String(s ?? '').trim().toLowerCase();

// Size sepatu/sandal diambil dari akhir nama artikel, misal "LUNE - BLACK 41" -> 41 (sama seperti logika import lama)
function ukuranDariArtikel(artikel, kategori) {
  const kat = String(kategori || '').toLowerCase();
  if (kat.includes('sepatu') || kat.includes('sandal')) {
    const m = String(artikel || '').match(/\b(3[0-9]|4[0-9])\b/);
    if (m) return m[0];
  }
  return '-';
}

// "LUNE - BLACK 41" (size 41) -> "LUNE - BLACK" ; barang tanpa size dipakai apa adanya
function modelDariArtikel(artikel, size) {
  const a = String(artikel || '').trim();
  if (size && size !== '-' && a.endsWith(size)) return a.slice(0, a.length - size.length).trim() || a;
  return a;
}

// Angka bulat >= 0. Mengembalikan null jika tidak valid. Contoh yang diterima: 5, "5", "1.250", "1,250"
function bacaAngka(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 && Math.round(v) === v ? v : null;
  const s = String(v ?? '').trim();
  if (!s || /-/.test(s)) return null;
  const digit = s.replace(/rp/ig, '').replace(/[\s.,]/g, '');
  return /^\d+$/.test(digit) ? parseInt(digit, 10) : null;
}

// ---------- Baca file Excel/CSV menjadi daftar baris ----------
// Judul kolom (baris 1): SKU, STOK wajib. ARTIKEL (atau ARTIKETL), KATEGORI, HPP opsional.
function bacaFileSO(xlsx, buffer) {
  const wb = xlsx.read(buffer, { type: 'buffer' });
  const baris = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
  const judul = (baris[0] || []).map(c => String(c).trim().toLowerCase());
  const idx = (...nama) => { for (const n of nama) { const i = judul.indexOf(n); if (i >= 0) return i; } return -1; };
  const kol = { sku: idx('sku', 'barcode'), stok: idx('stok', 'stock', 'qty'), artikel: idx('artikel', 'artiketl'), kategori: idx('kategori'), hpp: idx('hpp') };
  if (kol.sku < 0 || kol.stok < 0) {
    return { error: 'Judul kolom di baris pertama harus memuat "SKU" dan "STOK" (kolom ARTIKEL, KATEGORI, HPP boleh ada).' };
  }
  const ambil = (r, i) => (i >= 0 ? r[i] : '');
  const rows = [];
  baris.slice(1).forEach((r, i) => {
    const sku = String(ambil(r, kol.sku) ?? '').trim();
    const stokRaw = ambil(r, kol.stok);
    const artikel = String(ambil(r, kol.artikel) ?? '').trim();
    const kosong = !sku && String(stokRaw ?? '').trim() === '' && !artikel;
    if (kosong) return;
    if (sku.toLowerCase() === 'sku') return; // baris judul terulang
    rows.push({ baris: i + 2, sku, stokRaw, artikel, kategori: String(ambil(r, kol.kategori) ?? '').trim(), hppRaw: ambil(r, kol.hpp) });
  });
  return { rows };
}

// ---------- Inti perbandingan (tanpa mengubah database) ----------
// barangSistem: [{id, sku, artikel, kategori, size, stok, hpp}], rowsSO: hasil bacaFileSO().rows
function bandingkan(barangSistem, rowsSO) {
  const errors = [];
  const peta = new Map();
  barangSistem.forEach(b => peta.set(kunciSku(b.sku), b));

  const sudah = new Map();
  const valid = [];
  rowsSO.forEach(r => {
    const kunci = kunciSku(r.sku);
    const stok = bacaAngka(r.stokRaw);
    if (!r.sku) { errors.push(`Baris ${r.baris}: SKU kosong`); return; }
    if (sudah.has(kunci)) { errors.push(`Baris ${r.baris}: SKU "${r.sku}" sudah muncul di baris ${sudah.get(kunci)} (satu SKU hanya boleh satu baris)`); return; }
    sudah.set(kunci, r.baris);
    if (stok === null) { errors.push(`Baris ${r.baris}: STOK "${String(r.stokRaw).trim()}" untuk SKU "${r.sku}" harus angka bulat, minimal 0`); return; }
    if (!peta.has(kunci) && !r.artikel) { errors.push(`Baris ${r.baris}: SKU "${r.sku}" belum ada di sistem, kolom ARTIKEL wajib diisi agar bisa dibuat sebagai barang baru`); return; }
    valid.push({ ...r, kunci, stok });
  });
  if (!rowsSO.length) errors.push('File tidak berisi data SO.');
  if (errors.length) return { errors };

  const detail = [];
  const adaDiFile = new Set();
  valid.forEach(r => {
    adaDiFile.add(r.kunci);
    const b = peta.get(r.kunci);
    if (b) {
      const selisih = r.stok - b.stok;
      detail.push({
        barang_id: b.id, sku: b.sku, artikel: b.artikel, kategori: b.kategori || '', size: b.size || '-',
        model: modelDariArtikel(b.artikel, b.size), stok_sistem: b.stok, stok_so: r.stok, selisih,
        status: selisih === 0 ? STATUS.SESUAI : (selisih < 0 ? STATUS.KURANG : STATUS.LEBIH), hpp: b.hpp || 0
      });
    } else {
      const size = ukuranDariArtikel(r.artikel, r.kategori);
      const hpp = bacaAngka(r.hppRaw);
      detail.push({
        barang_id: null, sku: r.sku, artikel: r.artikel, kategori: r.kategori, size,
        model: modelDariArtikel(r.artikel, size), stok_sistem: null, stok_so: r.stok, selisih: null,
        status: STATUS.HANYA_DI_SO, hpp: hpp === null ? 0 : hpp
      });
    }
  });

  let stokNolTidakDiFile = 0;
  barangSistem.forEach(b => {
    if (adaDiFile.has(kunciSku(b.sku))) return;
    if (!(b.stok > 0)) { stokNolTidakDiFile++; return; }   // stok 0 dan tidak ada di file: tidak perlu ditandai
    detail.push({
      barang_id: b.id, sku: b.sku, artikel: b.artikel, kategori: b.kategori || '', size: b.size || '-',
      model: modelDariArtikel(b.artikel, b.size), stok_sistem: b.stok, stok_so: null, selisih: null,
      status: STATUS.TIDAK_ADA_DI_FILE, hpp: b.hpp || 0
    });
  });

  const hitung = s => detail.filter(d => d.status === s).length;
  const ringkasan = {
    total_sku_file: valid.length,
    jml_sesuai: hitung(STATUS.SESUAI),
    jml_kurang: hitung(STATUS.KURANG),
    jml_lebih: hitung(STATUS.LEBIH),
    jml_baru: hitung(STATUS.HANYA_DI_SO),
    jml_tidak_di_file: hitung(STATUS.TIDAK_ADA_DI_FILE),
    total_selisih: detail.reduce((t, d) => t + (d.selisih || 0), 0),
    stok_nol_tidak_di_file: stokNolTidakDiFile
  };
  return { detail, ringkasan };
}

// ---------- Simpan / baca sesi ----------
function simpanSesi(db, { user, namaFile, hasil }) {
  const r = hasil.ringkasan;
  const tx = db.transaction(() => {
    const info = db.prepare(`INSERT INTO so_sesi
      (nama_file, user_id, username, status, total_sku_file, jml_sesuai, jml_kurang, jml_lebih, jml_baru, jml_tidak_di_file, total_selisih, catatan)
      VALUES (?, ?, ?, 'MENUNGGU', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(namaFile || '-', user.id, user.username, r.total_sku_file, r.jml_sesuai, r.jml_kurang, r.jml_lebih, r.jml_baru, r.jml_tidak_di_file, r.total_selisih,
        `${r.stok_nol_tidak_di_file} SKU stok 0 tidak ada di file (tidak ditandai)`);
    const id = Number(info.lastInsertRowid);
    const ins = db.prepare(`INSERT INTO so_detail
      (sesi_id, barang_id, sku, artikel, kategori, size, model, stok_sistem, stok_so, selisih, status, hpp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    hasil.detail.forEach(d => ins.run(id, d.barang_id, d.sku, d.artikel, d.kategori, d.size, d.model, d.stok_sistem, d.stok_so, d.selisih, d.status, d.hpp));
    return id;
  });
  return tx();
}

function daftarSesi(db) {
  return db.prepare('SELECT * FROM so_sesi ORDER BY id DESC LIMIT 200').all();
}

function ambilSesi(db, id) {
  const sesi = db.prepare('SELECT * FROM so_sesi WHERE id = ?').get(id);
  if (!sesi) return null;
  const detail = db.prepare(`SELECT sku, artikel, kategori, size, model, stok_sistem, stok_so, selisih, status
                             FROM so_detail WHERE sesi_id = ? ORDER BY model COLLATE NOCASE, CAST(size AS INTEGER), sku`).all(id);
  return { sesi, detail };
}

// ---------- Terapkan ----------
// Hasil: { ok:true, diubah, baru, drift } | { ok:false, kode, message, drift? }
function terapkan(db, id, user, paksa) {
  const sesi = db.prepare('SELECT * FROM so_sesi WHERE id = ?').get(id);
  if (!sesi) return { ok: false, kode: 404, message: 'Sesi SO tidak ditemukan.' };
  if (sesi.status !== 'MENUNGGU') return { ok: false, kode: 409, message: `Sesi SO ini sudah ${sesi.status === 'DITERAPKAN' ? 'diterapkan' : 'dibatalkan'}.` };

  const rows = db.prepare('SELECT * FROM so_detail WHERE sesi_id = ?').all(id);
  const cari = db.prepare('SELECT id, stok FROM barang WHERE LOWER(sku) = LOWER(?)');

  // Stok sistem bisa berubah antara saat dibandingkan dan saat diterapkan (ada scan baru). Beri tahu dulu.
  const drift = [];
  rows.forEach(r => {
    if (r.status === STATUS.TIDAK_ADA_DI_FILE || r.status === STATUS.HANYA_DI_SO) return;
    const b = cari.get(r.sku);
    if (b && b.stok !== r.stok_sistem) drift.push({ sku: r.sku, saat_dibandingkan: r.stok_sistem, sekarang: b.stok });
  });
  if (drift.length && !paksa) {
    return { ok: false, kode: 409, perlu_konfirmasi: true, drift: drift.length, contoh: drift.slice(0, 5),
      message: `Ada ${drift.length} SKU yang stoknya berubah sejak perbandingan dibuat (ada transaksi baru). Lanjutkan tetap akan menimpa dengan angka SO.` };
  }

  let diubah = 0, baru = 0;
  db.transaction(() => {
    const upd = db.prepare('UPDATE barang SET stok = ? WHERE id = ?');
    const ins = db.prepare('INSERT INTO barang (sku, artikel, kategori, size, stok, hpp) VALUES (?, ?, ?, ?, ?, ?)');
    rows.forEach(r => {
      if (r.status === STATUS.TIDAK_ADA_DI_FILE) return;               // hanya ditandai
      const b = cari.get(r.sku);
      if (r.status === STATUS.HANYA_DI_SO) {
        if (b) { if (b.stok !== r.stok_so) { upd.run(r.stok_so, b.id); diubah++; } }   // sudah dibuat orang lain setelah perbandingan
        else { ins.run(r.sku, r.artikel, r.kategori, r.size, r.stok_so, r.hpp || 0); baru++; }
        return;
      }
      if (b && b.stok !== r.stok_so) { upd.run(r.stok_so, b.id); diubah++; }            // hanya kolom stok
    });
    db.prepare(`UPDATE so_sesi SET status = 'DITERAPKAN', diterapkan_at = CURRENT_TIMESTAMP, diterapkan_oleh = ?, catatan = ? WHERE id = ?`)
      .run(user.username, `${diubah} stok diubah, ${baru} barang baru, ${drift.length} SKU berubah sejak perbandingan`, id);
  })();
  return { ok: true, diubah, baru, drift: drift.length };
}

function batalkan(db, id) {
  const sesi = db.prepare('SELECT status FROM so_sesi WHERE id = ?').get(id);
  if (!sesi) return { ok: false, kode: 404, message: 'Sesi SO tidak ditemukan.' };
  if (sesi.status !== 'MENUNGGU') return { ok: false, kode: 409, message: 'Hanya sesi yang masih menunggu yang bisa dibatalkan.' };
  db.prepare(`UPDATE so_sesi SET status = 'DIBATALKAN' WHERE id = ?`).run(id);
  return { ok: true };
}

const KETERANGAN = {
  SESUAI: 'Sesuai',
  KURANG: 'Stok SO kurang dari sistem',
  LEBIH: 'Stok SO lebih dari sistem',
  HANYA_DI_SO: 'Belum ada di sistem (dibuat sebagai barang baru saat diterapkan)',
  TIDAK_ADA_DI_FILE: 'Ada di sistem tapi tidak ada di file SO (stok tidak diubah)'
};

module.exports = { STATUS, KETERANGAN, ukuranDariArtikel, modelDariArtikel, bacaAngka, bacaFileSO, bandingkan, simpanSesi, daftarSesi, ambilSesi, terapkan, batalkan };
