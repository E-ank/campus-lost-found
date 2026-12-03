import { NextResponse } from 'next/server';

// Verifikasi otomatis berbasis OCR/AI dinonaktifkan demi keamanan.
// Seluruh pendaftaran akun mahasiswa wajib ditinjau dan disetujui manual oleh Admin kampus.
export async function POST() {
  return NextResponse.json(
    {
      success: false,
      manualReviewRequired: true,
      error:
        'Verifikasi otomatis dinonaktifkan. Unggah foto KTM/SIAKAD dan lengkapi biodata Anda untuk ditinjau serta disetujui secara manual oleh Admin kampus.',
    },
    { status: 410 }
  );
}
